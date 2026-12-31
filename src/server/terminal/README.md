# src/server/terminal — integrated terminals & the agent launcher (M5)

The server side of spec §11: pseudo-terminal sessions in the project root that the web UI shows with
xterm.js, and the launcher that starts Claude Code / Codex / *(OpenCode)* OpenCode inside one. A terminal is arbitrary code
execution by design, so everything here is guarded several times (see "Security").

## Module map

| file | what |
|---|---|
| `backend.ts` | `loadPtyBackend()` — the PTY backend, loaded lazily (`createRequire(import.meta.url)`): `@lydell/node-pty` → `node-pty` → the python helper (POSIX) → unavailable with every reason. `PtyProcess` / `PtyBackend`: one small interface over all of them (bytes out, pid read lazily, exit as `{ exitCode, signal name }`, late `onExit` still called); `nodePtyBackend`, `probePython`, `signalName`; `pendingInput` (input not yet taken by the OS) and `patchUnixWriteStream` (node-pty's POSIX write queue backs off on EAGAIN instead of spinning; Windows: an 'error' listener on node-pty's input pipe) |
| `pyhelper.ts` | `PY_HELPER_SOURCE` + `pythonPtyBackend(python)` — a stdlib python pty relay (fd 0/1 bytes, fd 3/4 JSON control: resize, signals, pid, exit); non-blocking pty input (a big paste never deadlocks), SIGPIPE / SIGXFSZ reset in the child, hangs the shell up when the server dies |
| `shells.ts` | `resolveShell(kind, sys)` (pure, system injected) — POSIX `$SHELL -l` / `/bin/sh -l`, `bash` / `zsh` / `sh` / `pwsh` from PATH; Windows Git Bash (`--login -i`, `CHERE_INVOKING=1`; never WSL's `bash.exe`) else PowerShell else cmd; `availableShells`, `findGitBash`, `which`, `terminalEnv` (HALUGRAPH_URL / HALUGRAPH_ROOT / *(tracked prompts)* HALUGRAPH_TERMINAL — the session's id, sent back by the client —, TERM, COLORTERM, TERM_PROGRAM, LANG=C.UTF-8 when no locale; *(OpenCode)* on Windows `OPENCODE_GIT_BASH_PATH` = the Git Bash found, unless set; *(plugins)* on every platform `CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1` (`CLAUDE_SYNC_PLUGINS_VAR`) unless the environment has it — any value, the empty one included, in any spelling on Windows) |
| `stream.ts` | `Utf8Splitter` (frames never split a character), `OscTitleParser` (OSC 0 / 2, streamed), `ReplayBuffer` (last N bytes, never starts mid-character, framed ≤ 64 KiB), `sanitizeTitle` |
| `sessions.ts` | `TerminalManager` (`createSession`, `list`, `get`, `delete`, `close`, `'change'`) and `TerminalSession` (`attach` / `detach` clients, `input`, `control`, `resize`, `kill`); replay, titles, flow control, the typed `initialCommand`, the cap; *(halugraph AI)* `CreateSessionOptions.ai` → `TerminalInfo.ai` (kept after the exit), `aiModel` likewise; `defaultShellKind()` |
| `reaper.ts` | `startReaper()` (POSIX; null on Windows) — a detached `node -e` helper per server that holds the shells' pids and ends their trees when its stdin pipe closes, i.e. when the server dies **however** it dies (SIGKILL, crash). Started with the first session; `close()` on a graceful shutdown |
| `killTree.ts` | ending a whole process tree: `listProcesses` (Linux `/proc`, else `ps`), `treeMembers` (session + group + descendants), `signalAll`, `taskkillTree` (Windows), `sweepSuspendedOrphans` (Windows: programs a killed Git Bash left suspended), `pidAlive` |
| `token.ts` | `createTerminalToken` (32 random bytes, base64url), `tokenMatches` (constant time) |
| `config.ts` | `prepareTerminals(host, { enabled, allowRemote, load, lookup })` — on / off at startup (`TERMINAL_OFF_REASON`); a loopback host NAME must also resolve to loopback addresses only |
| `routes.ts` | `terminalApi(access, plugins)` (`/api/terminals*`, plugins at `/api/agents`), `terminalGuard`, `attachTerminalWebSocket` (`/ws/terminal/<id>?token=`), `TerminalRoutePlugin` |
| `agents.ts` | the agent launcher (`agentLauncher({ projectRoot })` — a `TerminalRoutePlugin`: `GET /api/agents/available`, `POST /api/agents/launch`) — see its header; *(M7)* hosted mode: `agentLauncher({ codexArgs: CODEX_HOSTED_SANDBOX_ARGS, loginHints: true, projectRoot })` — the Codex line `codex --sandbox danger-full-access "…"` (`agentLaunchCommand(…, args)`, quoted per shell like the prompt) and `CODEX_DEVICE_AUTH_HINT` while `codexAuthFile(env)` (`$CODEX_HOME/auth.json`, else `~/.codex/auth.json`) is missing; *(OpenCode)* see "OpenCode" below; *(M7, zip)* hosted only (`agentFiles` / `dismissAgentFiles` from `HostedStartOptions`): `GET /api/agents/available` adds `agentFiles` while the project holds an agent-files record (the detection's ~10 s cache, `?refresh=1`; a failure → `unknown`), `POST /api/agents/agent-files/dismiss {}` removes it — a local server has no field and no route (404); *(brands, spec §13.18)* `offer`: the AIs the site offers: only their programs are looked for, another launch is a 409 (`offerRefusal`) |
| `testTerminal.ts` | test-only: `Recorder` (a recording client), per-shell command `Dialect`s (sh / bash, cmd, PowerShell, Git Bash), `pidsWithCommandLine` (ps / Win32_Process), `waitFor`, `stripAnsi` |

Wiring (outside this folder): `server.ts` calls `prepareTerminals`, creates the `TerminalManager` and the
token, passes `{ access, plugins: [agentLauncher({ projectRoot: root })] }` (*(M7)* hosted: with the Codex options and `loginHints` above) to `createApp` (http.ts: the routes, the token in the
served index.html and in the "UI not built" page, `ServerState.terminals` in `GET /api/state`), attaches
`attachTerminalWebSocket` to the main TCP server only, turns `'change'` into state broadcasts and closes
the manager in `close()`. `ws.ts` leaves `/ws/terminal/*` upgrades to this module. `cli.ts` has
`--no-terminal`, `--allow-remote-terminal`, `HALUGRAPH_NO_TERMINAL=1` and prints `terminalLines`.

## Sessions

* **Start**: `createSession({ shell?, cols, rows, kind?, agent?, title?, initialCommand? })` → `TerminalInfo`
  (id `t<n>-<6 hex>`, never reused after a restart). The shell starts in the project root with the
  terminal environment. 400 for a size outside 1…1000 or a shell this system lacks (the hint lists the
  available ones), 409 beyond `maxSessions` (default 8) **running** sessions, 503 when unavailable or
  shutting down.
* **initialCommand** is *typed* into the shell (followed by Enter) once the prompt is out — the first output
  and then 200 ms of quiet, at the latest 4 s after the start — so the shell survives the program (the tab
  stays usable after the agent CLI exits). A function receives the resolved shell (quote for its kind;
  `''` types nothing).
* **Output**: whole UTF-8 characters → the replay buffer (last ~1 MiB) → every attached client as binary
  frames. OSC 0 / 2 titles update `TerminalInfo.title` (`{type:'title'}` to the clients, `'change'`).
* **Clients**: `attach` sends `{type:'replay',phase:'start'}`, the replay in frames of ≤ 64 KiB, `…'end'`,
  then `{type:'exit'}` for an exited session, then live output. Input from any client is written.
  `{type:'resize'}` with integers 1…1000; an equal size is a no-op (Git Bash under ConPTY can lose the
  first key after a resize).
* **Flow control**: a client with > 1 MiB unsent pauses the PTY (the program blocks) until every client is
  below 256 KiB; one stuck for 15 s is terminated (it reattaches and gets the replay).
* **Input back-pressure** (routes.ts): while more than 1 MiB of a session's input waits for the program
  (`pendingInput`), the client's WebSocket is not read (`ws.pause()`; TCP pushes back into the browser)
  until it is below 256 KiB. Nothing is dropped and the server's memory stays bounded (~2 MiB measured
  for a client sending 1 MiB frames in a loop; before: +240 MB for 200 MiB, and a busy CPU). A paused
  socket is not dropped by the heartbeat (it cannot read pongs then), and closing it resumes it first
  (else the close handshake waits 30 s).
* *(M7)* **`lastIoAt`**: input (`input()` with bytes) and output stamp `TerminalInfo.lastIoAt` at most every
  `IO_STAMP_MS` (10 s) — at most 10 s stale, and no per-chunk work beyond a clock read; the manager keeps the
  newest stamp of every session (also deleted ones): `TerminalManager.lastIoAt()` → `GET /api/activity` (the
  cloud's idle rule, spec §13.4). A stamp never emits `'change'`: it rides along with the next state broadcast.
  Clock: `TerminalManagerOptions.now` (tests).
* **Exit**: `running: false`, `exitCode`, `{type:'exit', code, signal}`; the session stays listed (its tab
  shows the exit) until deleted — at most 16 exited ones are kept.
* **Kill** (`delete`, `close`): POSIX — collect the tree (session, process group, descendants; before the
  hangup, because the parent chain is gone afterwards), SIGHUP + SIGCONT, SIGKILL for whatever is left after
  800 ms; Windows — before the console closes: (1) the processes attached to it, listed by node-pty's
  console-list helper (`windowsConsoleProcesses`, at most 1 s; it attaches through the shell's pid, so the
  shell must still live), (2) `taskkill /T /F` of the shell's tree (parent chain intact: MSYS forks
  included; native, so it works when the list timed out under load; at most 1 s), (3) what is left of the
  list, at once (TerminateProcess); then node-pty's kill (closes the pseudo console: what attached
  meanwhile ends); done as soon as the shell's process is gone (node-pty reports the exit ~1 s later,
  measured), else `taskkill /T /F` again after 1.2 s. From the start of a kill the session takes no input
  and reports none pending (a flooding client's socket, resumed to close, was paused again: 30 s). (Tree first was measured wrong: the list then
  finds nothing — the shell is gone — and a Git Bash background job whose subshell already ended escaped.) (node-pty's own kill lists and closes at the same time, so its list often came back empty;
  the processes then depended on the console's close event, and MSYS can hang in it — a bash killed
  mid-fork left the fork child waiting forever for its parent: a `bash.exe --login -i` holding its pseudo
  console, in 3 of 5 runs of sessions.test.ts; 0 of 4 with the list first.) node-pty forks that helper
  with the server's execArgv; `withoutExecArgv` gives it an empty one (a dev / test server's tsx and
  preloads made it slow enough to hold the server's exit for 2 s). At most ~2.2 s (§5.2: shutdown < 3 s). Clients are closed with 1000.
  (A taskkill of the shell *first* is worse — measured: Git Bash's background child then outlives the
  dead shell.) Windows, afterwards — the **orphan sweep** (`sweepSuspendedOrphans`), two passes. (1) The
  children of the killed shells and of every process that was attached to their consoles, exactly by parent pid (started after the shell; the pid gone or now younger):
  a program with a console of its own (`Start-Process -WindowStyle Hidden`) survives the console close, and
  Git's launcher (`bin\bash.exe`, the PTY's process) killed while it started the real bash left that bash
  running, blocked on the closed console (found by the e2e leftover check) — ended with `taskkill /T`, as
  POSIX ends a tree's descendants. (2) MSYS starts a program SUSPENDED and resumes it after its setup; a Git Bash ended in that gap (any hard end) leaves it
  suspended forever, holding its pseudo console (a headless conhost) open. Git Bash's prompt runs git on
  every prompt, so closing a tab while a prompt was drawn did this (~1 in 12–30 closes, measured). One
  PowerShell pass ends processes started in the kill window (from 3 s before), whose parent is gone (or is
  a younger process on a reused pid) and whose every thread is Suspended — only while more of this
  server's pseudo consoles exist than sessions run. In the background after `delete` (coalesced);
  `close()` waits for it until 2.8 s after it began (§5.2). The second pass looks only at programs of the
  killed Git Bash's own installation (`images`: `<root>` of `<root>\bin\bash.exe`; MSYS is what starts
  programs suspended; a never-started process has no ExecutablePath in WMI, so its command line's first
  word is its image) — unscoped, it ended another program's suspended orphan from the same window (seen
  between two test files). Sessions of other shells get no suspended pass. With the list and the tree
  kill, the first pass covers what our kills leave; the second is the fallback for the gaps between them.
* **A hard-killed server** (SIGKILL, OOM, crash): POSIX — the kernel only hangs the PTY up, so jobs that
  ignore SIGHUP (`nohup`, `trap '' HUP`) used to outlive the server (measured); the reaper (reaper.ts) now
  ends them like a graceful kill (session id — Linux keeps it across re-parenting —, group, descendants;
  SIGHUP, SIGKILL after 800 ms). Windows — the pseudo consoles close with the server process, which ends
  every attached process (measured: cmd `start /b`, PowerShell `Start-Process -NoNewWindow`, Git Bash
  background jobs, after `taskkill /F` of the server alone). `cli.test.ts` proves both. What escapes (as
  from any terminal emulator): a shell that already exited leaves its SIGHUP-ignoring jobs alone, and a
  program that leaves the session and the parent chain on purpose (a double-forking daemon).

## Security (spec §11)

| layer | rule |
|---|---|
| on / off | off with `--no-terminal` / `HALUGRAPH_NO_TERMINAL=1`; off with a non-loopback `--host` unless `--allow-remote-terminal` (then the CLI warns). A name counts as loopback only when it is `localhost` / `*.localhost` AND resolves to loopback addresses only (a failed lookup → off) |
| transport | only the main TCP listener: the agent's unix socket / named pipe answers 404 (`isTcpRequest` — fails closed), the WebSocket is not attached there; the preview listener has no API and no terminal WebSocket |
| Host / Origin | the global guard (§5.3) for REST (+ Fetch Metadata, JSON only); `checkUpgrade` for the WebSocket |
| token | per launch; embedded as `<meta name="halugraph-terminal-token">` into the served UI page (`/`, `/index.html`, app routes, the "UI not built" page; `Cache-Control: no-cache, no-store`) — only over TCP, never in the page fetched through the agent socket / pipe; REST header `x-halugraph-terminal-token`, WebSocket `?token=` exactly once; constant-time compare → 403. **What it does not do**: any local process that can reach the TCP port (another user on a shared machine included) can fetch `/` and read it — the token stops web pages (which cannot read the page), not local users; see the review log in ../PROCESS.md |
| availability | `/api/terminals*` and the WebSocket answer 503 with the reason as hint when terminals are unavailable (`/api/agents/*` only needs the token: listing CLIs works without terminals) |
| limits | WebSocket frames from the client ≤ 1 MiB (the UI splits bigger pastes), heartbeat 30 s, input back-pressure above 1 MiB pending, replay ≤ 1 MiB, ≤ 8 running + 16 exited sessions |

## Measured platform facts (real Linux and real Windows)

* `@lydell/node-pty` 1.2.0-beta.15 loads from the sources and from the esbuild bundle with
  `dist/server/node_modules/@lydell/…` next to `cli.mjs` (`backend.test.ts` builds such a bundle).
* ConPTY: cmd, Windows PowerShell and Git Bash pass the same session tests as sh / bash (echo, env, cwd with
  a space and unicode, resize, 20 000 lines, exit codes, titles, replay, kill of the tree incl. a
  background `ping`, cap, shutdown budget). `pty.pid` is 0 right after spawn (read lazily).
* Under ConPTY a **typed** character outside the BMP (emoji) reaches the console as two UTF-16 halves: Git
  Bash (MSYS) always turns it into U+FFFD, Windows PowerShell's line editor intermittently (seen under load).
  Output of emoji is fine everywhere; cmd and POSIX shells take typed emoji. The real-PTY tests type
  BMP-only text in Git Bash and PowerShell for that reason.
* node-pty's POSIX writer retries a full PTY input buffer with `setImmediate`: a 100 KB paste into a
  raw-mode program that is not reading kept a core at 100 % until the program read (patched: backoff 1 → 64 ms).
* node-pty's Windows input pipe has no 'error' listener: deleting a session while a paste was still queued
  ended the server process with `write EOF` (fixed: a listener). ConPTY pushes back on input too: node in
  raw mode reads it one key event at a time (~6 KB/s measured), so a big paste drains slowly there.
* The python helper: SIGPIPE must be reset in the child (else `yes | head` prints "Broken pipe"); its pty
  input must be non-blocking (a 1 MB paste into a program that echoes it deadlocked otherwise).

## OpenCode *(spec §11.6, §11.10)*

| what | rule (`agents.ts` unless named) |
|---|---|
| detection | `opencode` on the PATH: npm installs `opencode.cmd` + an sh shim + `.ps1` on Windows (the `.cmd` is found), Scoop / Chocolatey / a zip `opencode.exe` |
| version | `--version` prints a bare `X.Y.Z` (only a line that is just a version counts); major 0 → outdated (`OPENCODE_OUTDATED_HINT`: the archived Go `opencode` or a pre-1.0 OpenCode) — except a preview build, `0.0.0-<channel>-<YYYYMMDDHHMM>` (npm's `beta` / `next` / `dev`, a build from source; the channel starts with a letter, so never a Go pseudo-version): current, with `opencodePreviewHint(v)` |
| broken install | npm's `opencode-ai` without its install script leaves a placeholder text file: its text (Linux), `ENOEXEC`, on Windows cmd.exe's "This version of … is not compatible with the version of Windows you're running" through npm's `opencode.cmd` and Node's `spawn UNKNOWN` for the `.exe` itself (both measured on real Windows), "not a valid Win32 application" / "cannot execute the specified program" / exit 193 / `EFTYPE` → outdated with `OPENCODE_REINSTALL_HINT` (`OPENCODE_BROKEN_PATTERNS`; a non-English Windows prints another text: then "printed no version — may still work") |
| checked versions | `OPENCODE_CHECKED_VERSIONS` (the opt-in suite passed with them; the workspace image's `OPENCODE_VERSION` must be one — `src/cloud/wsd/workspaceImage.test.ts`); below `OPENCODE_TESTED_VERSION` (the oldest) → `opencodeOlderHint(v)`, never a block |
| no `opencode.json` | the project root (`projectRoot`, from server.ts in both modes) has neither `opencode.json` nor `opencode.jsonc` as a regular file → `OPENCODE_NO_CONFIG_HINT` (re-checked with the detection) |
| a model set up? | `opencodeModelSetUp(env, readText, platform, projectRoot)`, pure: `OPENCODE_AUTH_CONTENT`; OpenCode's `auth.json` (`opencodeAuthFile`: `$XDG_DATA_HOME/opencode/` — absolute only —, else `<home>/.local/share/opencode/`; home = `USERPROFILE` then `HOME` on Windows) with an entry (not empty, not `{}`); a `"model"` / `"provider"` key in `OPENCODE_CONFIG_CONTENT`, the `OPENCODE_CONFIG` file, `<config>/opencode/{config.json,opencode.json,opencode.jsonc}` or the project's `opencode.json(c)`; a provider's key with a value — only `OPENCODE_PROVIDER_KEY_VARS` (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, …: providers OpenCode loads before OpenCode Zen), never any `*_API_KEY` (`TAVILY_API_KEY` is no provider: OpenCode would pick Zen's free model). Files are read with `readTextFile` (first MiB; a folder / unreadable file = none) |
| held-back prompt | no model → `AgentCliInfo.firstPrompt: false` + `OPENCODE_NO_MODEL_HINT` (local) / `OPENCODE_SIGN_IN_HINT` (hosted, `loginHints`); the launch types plain `opencode`, so nothing goes to OpenCode Zen's free model by accident. The launch route checks again (`AgentDetector.modelSetUp`), drops the cached list when the answer changed, and answers `{terminal, firstPrompt: false}` when it launched without the prompt (absent: with it) |
| launch line | `opencode --prompt "Read AGENTS.md and strictly follow it."` (`PROMPT_ARGS`: a bare argument is the folder to open), or `opencode`; Windows program words as for Codex (`opencode.cmd` in PowerShell, Git Bash: the sh shim or `cmd //c opencode.cmd`); hosted: unchanged (no sandbox flag) |
| hint order | `hint`: no-config → version (older / preview / unreadable); *(halugraph AI)* `modelHint`: no-model / sign-in, apart from `hint` in both modes (the card shows `hint` then `modelHint`); missing and outdated get only their own hint |
| Git Bash | `shells.ts` `terminalEnv` sets `OPENCODE_GIT_BASH_PATH` on Windows (the session's own bash.exe in Git Bash, else `findGitBash`), unless the environment has it: `"shell": "bash"` in opencode.json would otherwise fall back to WSL's `bash.exe` or PowerShell when `git` is not on the PATH (measured on Windows 11, spec §11.10) |

| plugins | *(plugins, spec §11.2, §2.1)* `terminalEnv` sets `CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1` unless the server's environment has it (any value; `CLAUDE_CODE_SYNC_PLUGIN_INSTALL=` is the user's off switch): Claude Code started in a halugraph terminal — by the launcher or typed by hand — installs the project's enabled plugins from a marketplace already on the computer when it starts, so they load from its first request, also in a new project's first, untrusted session once trust is answered (measured with 2.1.287 and, offline in a network namespace, 2.1.294: `e2e/claude-plugins-tui.spec.ts`). The launch line does not change; Codex, OpenCode and shells ignore the variable |
| halugraph AI | *(spec §11.6, §13.17; hosted only)* `HostedStartOptions.ai` (`HalugraphAiDeps`: the model, the workspace's `opencode.json` and launcher script) → `agentLauncher({hosted, halugraphAi})`. A found, current OpenCode gets `AgentCliInfo.halugraphAi: {model}` while both files are regular files (`halugraphAiFilesReady`: `lstat`, a symlink never counts; with the detection's cache). OpenCode's no-model / sign-in hint is `modelHint`, apart from `hint` (no-config, version), in both modes; the card joins them, so local mode reads as before. `POST /launch {agent: 'opencode', ai: 'halugraph'}` checks the files again (`AgentDetector.halugraphAi()`), then the default shell (`TerminalManager.defaultShellKind()`: POSIX only, else 409 `HALUGRAPH_AI_SHELL_REFUSAL`), then OpenCode as for any launch. It types `halugraphAiLaunchCommand` = `<launcher> --prompt "Read AGENTS.md and strictly follow it."` (always the first prompt: `modelSetUp` is not asked, the server's environment never gains `OPENCODE_CONFIG*`) in a session titled `HALUGRAPH_AI_TERMINAL_TITLE` ("OpenCode · halugraph AI") with `TerminalInfo.ai: 'halugraph'`, and answers `{terminal, ai: 'halugraph'}`. Without the capability: 409 `HALUGRAPH_AI_RESTART_REFUSAL` (hosted) / `HALUGRAPH_AI_LOCAL_REFUSAL` (local). `ai` with another agent or another value: 400. The real-bash test runs the generated launcher with a fake `opencode` on PATH (Linux; on Windows the counterpart asserts the 409 shell refusal). **Several models:** where the site lists them, `HalugraphAiDeps.models` (the default first) → `halugraphAi: {model, models}`. A launch's `aiModel` (only with `ai`, else 400) must be one of them, else 409 `halugraphAiModelRefusal`; also with `auto`, whose one start is then still free. Where the files offer several, the model is always the launcher's first argument, `--halugraph-model=<model>`: every project start writes the workspace's files again, so the launch reads what `opencode.json` offers now (`halugraphAiConfigModels`, `halugraphAiStart`) and refuses a model that is gone the same way. Session and answer say `aiModel` where there is a list or the request named one: with a single model everything reads as before. **The local model** (`HalugraphAiDeps.local`): `halugraphAi.local` while the files have it too (`halugraphAiConfigLocal`). `halugraphAiStart` decides about a local id first: started by that name or refused with the same 409, never a Gemini model in its place; the session always says `aiModel`. With `auto` it is 409 and the one start stays free; by hand it writes `setAutoAllowed(false)` |
| automatic start | *(auto start, spec §13.17; hosted only)* `AgentRoutesDeps.autoStart` (`agentSeen`, the choice in the clone's git config, `started`): `auto: true` on a halugraph AI launch is taken synchronously, at most once in a run (409 `auto-start-refused`); `autoStart: true` in `GET /available` while it would be accepted; `POST /auto-start {allowed}`; a choice that cannot be written is kept, said (`notWritten`) and tried again with the next request. Its session (`CreateSessionOptions.auto`) does not count for `TerminalManager.lastIoAt()` until it is used (`autoUsed()`, or input that is not `isTerminalReply`; the manager then emits `'used'`) |

## Testing the launcher

* Only with the fake CLIs (`e2e/fake-agents/`, or `fakeAgentCli` in `agents.test.ts`) — never a real agent.
* *(OpenCode)* A test server runs with the OpenCode guard environment (`applyOpenCodeGuard` in `agents.test.ts`;
  spec §11.9): `OPENCODE_DISABLE_AUTOUPDATE=1`, `OPENCODE_DISABLE_MODELS_FETCH=1`,
  `OPENCODE_CONFIG_CONTENT={"disabled_providers":["opencode"]}`, and none of the developer's `*_API_KEY`,
  `OPENCODE_AUTH_CONTENT`, `OPENCODE_CONFIG` or `XDG_*` folders — they would also flip the model check. The
  real-server test launches the fake `opencode` with no model (plain line: no argument), then writes an
  `auth.json` into the test world's home and launches again (`--prompt` and the prompt, two arguments).
* *(M6)* A test server that starts shells runs with `HOME` = the test's own empty folder: a user's
  `~/.bashrc` put `~/.local/bin` (with the real `claude`) before the fakes, and `agents.test.ts` once started
  the REAL Claude Code (it stopped at its trust question; nothing was written). Before it launches, the
  real-server test asks the session's shell — started the way a session starts it (`resolveShell` +
  `terminalEnv`, login and interactive) — where it finds the CLI (`shellFinds`), and refuses unless it is the
  fake. Server AGENTS.md rule 36.
* *(plugins)* The one exception to "only the fake CLIs": `e2e/claude-plugins-tui.spec.ts` (opt-in,
  `HALUGRAPH_TEST_CLAUDE` + `HALUGRAPH_TEST_CLAUDE_SESSION=1`) types the REAL `claude` into a terminal (not through
  the launcher) to prove the plugins load — against the fake Messages API only, the server's environment an allow
  list (templates/claudeTestEnv.ts) under `withClaudeGuards`, in an empty network namespace on Linux (e2e/README.md).
* The launch line does not change for MCP (M6): the CLI starts the project's relay itself from `.mcp.json` /
  `.codex/config.toml` / *(OpenCode)* `opencode.json` in the folder it was started in, which the launcher makes the
  project root.
