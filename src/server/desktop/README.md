# src/server/desktop — desktop starts and installed copies *(installers)*

The Node side of the desktop packages (spec §14): what an installed copy is and the files in its install folder
`<B>`, which folder a desktop start may make a project, the folder picker and dialogs, the login-shell PATH, the
desktop flow, the idle stop, automatic updates, the dependency report and the start page.

The pure rules, tables and every text are in [`src/shared/desktop.ts`](../../shared/desktop.ts) (`DESKTOP_TEXT`,
`DESKTOP_DEPENDENCIES`, `installPaths`, `parseManifest`, `parseSignatureLine`, `keyIdOf`, `updateDue`, the no-path
constants `NO_PATH_INSIDE_PROJECT` / `STOP_NO_PATH` …); the release keys in
[`src/shared/releaseKeys.ts`](../../shared/releaseKeys.ts). The native and shell parts live in `packaging/`; the build
in `scripts/package.mjs`, signing in `scripts/sign-release.mjs`.

## Modules

| file | what | spec | state |
|---|---|---|---|
| `install.ts` | `appDir` (`<app>`, canonical: `InstanceInfo.app`), install folders (`isInstallFolder`, `insideInstallFolder`), installed copies (`installedCopy`, canonical paths), the files in `<B>` (`readInstallJson` / `writeInstallJson`, `readCurrent` / `writeCurrent`, `readReleaseJson`, `readUpdateState` / `writeUpdateState` — readers ignore unknown keys, writers keep them), `installInfo` (`ProjectInfo.install`), `initRefusal` (no new project inside an install folder or `$HALUGRAPH_HOME`) | §14.7, §5.1 | done |
| `classify.ts` | `classifyFolder` (the six rules of §14.5 step 4, plus a file / an unlistable folder), `projectContaining` (also §5.1's no-path searches; `includeHomeAndRoot` for `stop`), `gitFacts`, `parseUserDirs`, `userFolderCandidates`, `isFileSystemRoot`, `samePath` | §14.5, §5.1 | done |
| `picker.ts` | the folder picker: `pickerCommands` (pure, a `platform` argument: Windows `$HALUGRAPH_LAUNCHER --pick-folder` when it is a `halugraph.exe`, then PowerShell 5.1 with the fixed `POWERSHELL_PICKER_SCRIPT` as `-EncodedCommand`, values only in `HLG_TITLE` / `HLG_START`; macOS `osascript … -- <prompt> <start>`; Linux with a display (`displayReachable`) zenity, then kdialog; `HALUGRAPH_DIALOGS=none` / `=<program>`, `programCommand`: a `.js` / `.mjs` program runs with this Node), `runDialogProcess` (the runner the dialogs share: no shell, `windowsHide`, stdin ignored; a picker's answer is its **first stdout line**, taken before the program exits; an injected `LimitTimer` kills a silent one), `pickFolder` (picked / cancel = exit 1 with nothing printed / unavailable = `UNAVAILABLE_STDERR_RE`, a failed start, another exit, the limit, a line that is not an absolute path → the next picker), `takeActivationToken` (`XDG_ACTIVATION_TOKEN` / `DESKTOP_STARTUP_ID` out of the server's env, to the first dialog that starts). Tests: builders with hostile values, fake programs (order, not durations), the real zenity under `xvfb-run` + XTest | §14.5 step 3 | done |
| `dialogs.ts` | `confirmCommands` / `messageCommands` (Windows `halugraph.exe --confirm` / `--message [--link]`, else PowerShell `MessageBox` with fixed scripts reading `$env:HLG_*`; macOS `display dialog` with the values as `argv`, osascript prints `yes` / `no` / `ok` / `link`; Linux `zenity --question` / `--error` with `--no-markup`, else kdialog; the link as text where there is no link button, `messageText`), `confirmAnswer` / `messageAnswer` (each backend's exit codes), `confirmDialog` / `messageDialog` (`unavailable` when no backend could show it: a confirm then goes to the start page, a message only to the log) | §14.5 Dialogs | done |
| `shellEnv.ts` | the login shell's PATH: `loginShellCommand` (`$SHELL -i -l -c` — csh / tcsh `-i -c`, nu `^'<node>'` — with `'<node>' -e PATH_SCRIPT <marker>`, the node path quoted per shell; a line break, or a `!` for csh, refused), `parseLoginShellOutput` (between the first two markers), `mergeLoginPath` (the shell's, the server's own, the folder of `process.execPath`), `loginShellPath` (stdin `/dev/null`, its own process group killed at the injected limit or on abort; the answer taken at the second marker), `applyLoginShellPath` (sets `env.PATH`; on a failure keeps it plus that folder and logs why). Tests: fake shells (noise, EOF, a hang with a child, exit 1, a lingering daemon) and a real `bash -i -l` in a temp HOME | §14.5 step 2 | done |
| `recent.ts`, `logs.ts` | `readRecent` / `addRecent` (atomic, `JSON.stringify(_, null, 2)` + LF, unknown keys kept) / `pickerStartFolder` (the newest recent folder that is still a folder, else home); `logDay`, `expiredLogs` (more than 14 calendar days before today, local dates, by the name; a name that does not parse is kept), `pruneDesktopLogs`, `desktopLogFile` | §14.5 | done |
| `flow.ts` | `runDesktop` (`DesktopFlowOptions`, every dependency injectable): *(desktop)* old logs removed; the activation token taken; the picker and *(desktop, POSIX)* the login shell's PATH together (the start waits for both; a cancel aborts the shell); the classify loop (refused → its message → the picker again; ask → `confirmYes` new / `confirmNo` the picker again / no dialog → the start page, a terminal start prints the question and `noProjectHere`); no picker → the start page (`--desktop`) or `noProjectHere`, exit 1; *(desktop)* the background update once the folder is chosen; the start (`StartOutcome`: started → the server's exit code, running → the browser at its URL, exit 3, error → *(desktop)* `errorTitle` with the hint, `errorDetails` and the `getGit` link); `recent.json` after a start or an already-running one; the start page's `startProject` wraps the same start (no browser: the page navigates) | §14.5, §14.6 | done |
| `detach.ts` | `withoutDetach`, `detachCommand`, `detachSelf` (`process.execPath` + its flags + the script + the arguments without `--detach`, `detached: true` → `setsid()`, stdin ignored, stdout / stderr appended to the day's log, `unref`; the caller exits 0) | §14.4 | done |
| `idle.ts` | `startIdleStop` (every `IDLE_CHECK_MS` a reading through `idleStep`; `onIdle` once; a reading that throws counts as use; clock and timer injected; the default timer is unref'd). `server.ts` wires it for `idleStop` servers over the values of `GET /api/activity` (the agent activity on the same clock) and logs `idleStop` | §14.5 | done |
| `hooks.ts` | `DesktopHooks`: the seam through which `cli.ts` and `flow.ts` call `runUpdate`, `maybeStartBackgroundUpdate`, `dependencyReport`, `formatReport` and `startStartPage` (`defaultDesktopHooks()` = the real modules; the CLI tests inject fakes through `main(argv, io, { hooks })`) | §5.1 | done |
| `commands.ts` | the CLI's desktop commands: `runCheck` (`--json`; `formatReport`'s `install` from `installedCopy`; exit 1 when a required row is missing), `runUpdateCommand` (only in an installed copy, else `notInstalledUpdate`), `runUninstall` (only in an installed copy, else `notInstalledUninstall`; Windows refuses inside halugraph's terminal; then `sh <B>/uninstall.sh [--yes]` / `<B>\uninstall.exe [/S]`, stdio inherited, its exit code), `runStopAll` (`--all [--app-under <dir>]`: in parallel, one line each in root order, `stopAllNothing`, `stopAllLeft` for the others — those without `app` included), `stopInstance` (`POST /api/shutdown`, ≤ 5 s), `appRelease` (`release.json`, else `dist/build-info.json`, else `<version>-dev`) | §5.1, §14.2, §14.7 | done |
| `update.ts` | automatic updates: `runUpdate` (`now` / `auto` / `on` / `off`; steps 1–10 of §14.7; the floor `seq` = the highest of the state's, the running payload's and the one `current` names; the stable files rendered **before** `current` is written; `--auto`'s self-limit aborts requests, tar and the `--version` check, removes its `.download` / `.partial` and the lock, then exits, writing nothing more), `maybeStartBackgroundUpdate` (when `updateDue`: `node <app>/bin/halugraph.js update --auto`, detached, `windowsHide`, output to `<H>/desktop/logs/desktop-<yyyymmdd>.log`, working folder `<B>`). Optional test fields: `keys`, `source`, `fetch`, `platform`, `nodeMajor`, `liveInstances`, `runVersion`, `limit`, `exit`, `isAlive`, `timeouts`, `runReg` | §14.7 | done |
| `manifest.ts` | `checkSourceUrl` (https; a loopback http URL only for a test-channel payload), `fetchCapped` (`redirect: 'error'`, `User-Agent: halugraph-updater/<R>`, an injected limit, the body cut off at the cap while streaming), `verifyManifest` (key by id, ed25519 over the exact bytes, then `parseManifest`), `fetchManifest`, `downloadPackage` (SHA-256 while streaming, cut at `size`, deleted on any failure) | §14.7 steps 2, 3, 7 | done |
| `versions.ts` | `checkPayload` / `runVersionCheck` (the step-8 checks; `--version` outside the version folder), `planStableRefresh` / `applyStableRefresh` (Windows rename-aside `.old-<n>`; POSIX temp + rename, rendered with `<B>`/`<H>` as `install.sh` renders them; Linux entry only when it is this `<B>`'s; never the macOS `.app`), `LINUX_ICONS` (the payload's icon names), `displayVersionCommand` (`reg.exe`, HKCU only), `cleanupVersions` / `keepReason` / `holdsProject` (conservative: kept while a live instance has no `app`; Windows `EBUSY` / `EPERM` = in use) | §14.7 steps 6, 8–10 | done |
| `unpack.ts` | `unpackArchive` with the system `tar` (`tarCommand`: Windows `%SystemRoot%\System32\tar.exe` by absolute path; the target as working folder, the archive named relative to it), `walkPayload` (no links / devices / FIFOs, 20 000 entries, 64 MiB); any failure deletes the target | §14.1 Unpacking | done |
| `lock.ts` | `update.lock` (`O_EXCL`, `{pid, startedAt}`; stale when the pid is dead or 30 min old; `lockIsStale`, `pidAlive`) | §14.7 step 1 | done |
| `updateTestKit.ts` | test only: test keys, payloads and archives made with the system `tar`, a signed manifest, a loopback `/_/dl/` server that records requests, an installed copy in a temp world, `snapshot` | §14.10 | done |
| `xvfbTestKit.ts` | test only: an X display for the real-zenity tests (picker, dialogs, `packaging/posixLauncher.test.ts`) that never outlives its test — `startXvfb` / `withXvfb` (a detached watchdog runs `xvfb-run -a -f <auth>` around a command living on a pipe only the runner holds: a stop, a failed or timed-out test (`stopAllXvfb` in `afterEach`) or a killed runner ends the whole process group, X server included, and its folder), `xvfbLeftovers` (the leftover guard: processes still carrying a display's marker), `runInGroup` (a limit that kills the whole process group, not just the first process; what the command left in its group goes after it exits). Why: a `spawnSync(xvfb-run …, { timeout })` once left `Xvfb :101` running under init | §14.10 | done |
| `deps.ts` | the dependency report (`halugraph check`, `GET /api/dependencies`, the Welcome card): `dependencyReport` (node from `process.versions.node`; git through `findExecutable` + `git --version`, macOS stub paths only after `xcode-select -p`, Windows also Git Bash; python: `$HALUGRAPH_PYTHON`, `python3`, `python`, Windows `py -3` with `PYTHON_PROBE`, which also prints the version — 3.7 is `old`; the agents through `detectAgent`), `formatReport` (`halugraph check`'s text, no final newline), `runProbe` (one probe: `windowsHide`, stdin closed, 5 s, killed with its process group / tree; `.cmd` through cmd.exe). Tests inject the platform, env, clock, Node version, runner, agent check, Git Bash lookup and macOS stub paths | §14.2 | done |
| `startPage.ts`, `startPageHtml.ts` | the start page: `startStartPage` (a listener on `127.0.0.1`, an ephemeral port, behind `checkRequest` + `checkFetchMetadata` of `security.ts`; the one-time token → the `hlg_start_<port>` cookie, HttpOnly, SameSite=Strict, Path=/start/; without it every request is 404 and does not keep the page alive; `GET /start/api/folders`, `GET /start/api/recent`, `POST /start/api/open` → 400 refused / 409 ask / 200 `{url}` / 500 a failed start / 503 one already starting; the listener closes once the 200 is flushed; the 15-minute lifetime on an injected `now` + `schedule`), the pure rules `newFolderProblem`, `startPathProblem`, `parentFolder`, `sortFolderNames`, `listFolders`, the texts only the page needs (`START_TEXT`); `startPageHtml.ts`: the one constant page (`START_PAGE_HTML`, one inline script and one style, `START_PAGE_CSP` with their SHA-256, the UI's colours and favicon, `START_PAGE_WORDS`). Tests: `startPage.test.ts` (every refusal, the token, the cookie, the guard, the routes, the lifetime, the real `startServer`), `startPageHtml.test.ts` (the CSP, nothing a hash cannot cover), `startPageHtml.dom.test.ts` (the script in jsdom, POSIX and Windows paths), `e2e/desktop-start.spec.ts` | §14.6 | done |

## Interfaces between the modules (fixed; an implementer may add optional fields only)

`install.ts`, `classify.ts`:

```ts
appDir(from?: string): string                                                // <app>, canonical; InstanceInfo.app
isInstallFolder(dir: string): Promise<boolean>
insideInstallFolder(p: string, platform?): Promise<string | null>            // the install folder, or null
installedCopy(appDir: string, platform?): Promise<{ base, release, appDir } | null>   // canonical paths
readInstallJson(base): Promise<InstallJson | null>;  writeInstallJson(base, value: InstallJson, opts?: RetryOptions): Promise<void>
readCurrent(base): Promise<string | null>;           writeCurrent(base, release: string, opts?: RetryOptions): Promise<void>
readReleaseJson(appDir): Promise<ReleaseJson | null>
readUpdateState(base): Promise<UpdateState | null>;  writeUpdateState(base, state: UpdateState, opts?: RetryOptions): Promise<void>
installInfo(appDir, platform?): Promise<InstallInfo | null>
initRefusal(folder: string, halugraphHome: string, platform?): Promise<string | null>   // refusedOther, or null; '' = ~/.halugraph
classifyFolder(folder: string, opts: ClassifyOptions): Promise<FolderClass>
projectContaining(dir: string, opts: { home: string; platform?; includeHomeAndRoot?: boolean; hasProject?(dir): Promise<boolean> })
  : Promise<string | null>                         // starts: never home or a root; `stop` without a path: includeHomeAndRoot
gitFacts(dir: string, timeoutMs?): Promise<{ top: string; hasCommits: boolean } | null>
```

`ClassifyOptions` = `{ home, halugraphHome, platform?, env?, git? }` (`halugraphHome` `''` = not set:
`<home>/.halugraph`); `FolderClass` = `{kind: 'project', root}` | `{kind: 'new', path}` | `{kind: 'ask', path, items,
repo?, text}` | `{kind: 'refused', path, reason, message}` (`reason`: `install-folder`, `halugraph-home`, `home`,
`root`, `user-folder`, `not-folder`, `unreadable`).

What `cli.ts` / `server.ts` / `flow.ts` call (through `hooks.ts` — `DesktopHooks` — so the CLI's tests inject fakes):

```ts
// update.ts (optional test fields: RunUpdateOptions in update.ts)
runUpdate(opts: { mode: 'now' | 'auto' | 'on' | 'off'; appDir: string; env?: NodeJS.ProcessEnv },
          io: { out(line: string): void; err(line: string): void; now(): number }): Promise<number>   // the exit code
maybeStartBackgroundUpdate(appDir: string, env: NodeJS.ProcessEnv, now: number,
                           deps?: { spawn?; platform? }): Promise<boolean>     // spawned? never throws
// `--auto`: the CLI's process ends when runUpdate resolves (the 10-minute timer is unref'd); at the limit runUpdate
// calls process.exit(1) itself. `update` prints to io.out / io.err as §14.7 says; `--auto`'s io is the log.
// deps.ts
dependencyReport(opts?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; now?: () => number }): Promise<DependencyReport>
formatReport(report: DependencyReport, info: { release: string; appDir: string; install: { base: string; autoUpdate: boolean } | null }): string
// startPage.ts
startStartPage(opts: { home: string; halugraphHome: string; platform?: NodeJS.Platform;
                       env?: Readonly<Record<string, string | undefined>>; git?: (dir: string) => Promise<GitFacts | null>;
                       open(url: string): void;
                       startProject(folder: string): Promise<{ url: string; alreadyRunning?: boolean }>;
                       lifetimeMs?: number; now?: () => number;
                       schedule?: (fn: () => void, ms: number) => () => void })   // the lifetime check's timer
  : Promise<{ url: string; done: Promise<'opened' | 'running' | 'expired'>; close(): Promise<void> }>
// 'running' → the CLI exits 3 after the answer; 'expired' → exit 1. `env` / `git` go to classifyFolder. A newFolder is
// never created before the verdict: `new` → startProject(path) creates it (§14.6). startProject is §14.5 step 5 (init,
// the server in this process, recent.json) and must NOT open a browser: the page navigates to the URL itself. A thrown
// error's message and `hint` reach the page (500). `close()` ends it as 'expired'. `url` is the token URL `open` got.
```

Shared rules the modules call (pure, `src/shared/desktop.ts`): `idleStep(lastUseAt, reading, now)` (idle.ts),
`parseRecentJson` / `addRecentFolder` (recent.ts, startPage.ts), `desktopLogName(date)` (logs.ts),
`dependencyRow(id, os, state)` / `reportDetail(row)` / `reportLine` (deps.ts), `renderTemplate` / `installTimeValues`
(the updater's stable-file refresh), `isLoopbackHttpUrl` (manifest.ts).

`DependencyReport`, `DependencyRow`, `Start*` are in `src/shared/api.ts`; `InstallInfo` in `src/shared/types.ts`;
`InstanceInfo.app` in `src/server/instance.ts` (written by `server.ts` as `appDir()`, read by `stop --all
--app-under` and the updater's clean-up; both sides compared canonically, `isInside` by the platform's rules).

## Rules for this folder

* **Every wall-clock expectation is injected** (limits, clocks, the 10-minute self-limit, the 30-minute idle stop) and
  tests assert the order of events, never durations.
* **Test worlds:** `HALUGRAPH_NO_UPDATE=1`, `HALUGRAPH_HOME`, `HOME` (Windows `USERPROFILE`) in a temp folder, the
  OpenCode guards, `BROWSER` a fake opener; no test contacts halugraph.com, commits in the working tree or writes `dist/`.
* **Deleting is conservative** (AGENTS.md): an install folder is recognised loosely (`isInstallFolder`), a version
  folder holding a `.hlg` is never removed, a live instance without `app` keeps every version folder.
* **Windows without a Windows machine:** platform rules are pure helpers with a `platform` argument, tested on every OS;
  a real-Windows suite names its reason in the title when it is skipped (never a silent skip).

Spec: §14 (and §5.1, §5.2, §5.4, §7.5, §7.7, §10, §13.14 for the edits around it).
