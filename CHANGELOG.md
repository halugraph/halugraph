# Changelog

## Unreleased

### Project renamed to halugraph

The product is now called **halugraph** (short form **hlg**). This is a clean break: there is no
compatibility code for the earlier names.

- **Commands.** The server is `halugraph <folder>` (`bin/halugraph.js`, `bin/halugraph.cmd` on Windows; also
  `halugraph init | list | stop`). The agent client in every project is `tools/cmd/halugraph-client` (+
  `halugraph-client.cmd`), documented in `tools/doc/halugraph-client.md`; Codex's rule file is
  `.codex/rules/halugraph.rules`.
- **Project file.** A project is a folder with a `.hlg` file (YAML: `halugraph` version, name, description,
  main graph, created). The `GET /api/all` / `POST /api/save` field is `hlg`.
- **Home folder and environment.** Instances are registered under `~/.halugraph` (`HALUGRAPH_HOME`). Every
  environment variable starts with `HALUGRAPH_`: `HALUGRAPH_PORT`, `HALUGRAPH_PREVIEW_PORT`, `HALUGRAPH_POLL`,
  `HALUGRAPH_UI_DIR`, `HALUGRAPH_MAX_ATTACHMENT_MB`, `HALUGRAPH_NO_TERMINAL`, `HALUGRAPH_FROM_SOURCE`, and
  for the client and terminals `HALUGRAPH_ROOT`, `HALUGRAPH_URL`, `HALUGRAPH_PYTHON`. Terminal tabs set
  `TERM_PROGRAM=halugraph`.
- **Generated apps.** The runtime is `src/hlg-runtime.ts` (`HLG_RUNTIME_VERSION`), the default styles use
  `hlg-*` classes and `--hlg-*` CSS variables, and the seeded node types describe those names.
- **Wire names.** Request headers `x-halugraph-client` and `x-halugraph-terminal-token`, the preview header
  `X-Halugraph-Build`, the drag-and-drop types `application/x-halugraph-*`, and the `halugraph-sketch`
  keyword of the scene embedded in sketch PNGs.
- **No compatibility with projects created before the rename.** Such a folder has no `.hlg` file, so
  `halugraph <folder>` initializes it as a new project, adding the missing files next to the old ones
  (existing files such as `AGENTS.md` are kept, so the agent would follow outdated instructions). Create a
  fresh project and copy your own `graphs/` and `assets/` into it. Sketches saved before open in the sketch
  pad as a background picture, not as editable strokes.

### M5 — integrated terminal & agent launcher

The web UI has terminal tabs — real shells on the server's machine, in the project folder — and a
**Start agent** launcher that starts Claude Code or Codex in one, so an artist never needs a terminal
window of their own. Built test-first on Linux and verified on **real Windows 11** (ConPTY: cmd, Windows
PowerShell and Git Bash) through `scripts/win-test.mjs`; four builders, four adversarial reviewers and a
Windows e2e pass. Spec §11 describes it as implemented; §5.1, §5.3, §5.4, §6, §7 and §9 carry *(M5)*
notes. Test status at the end of M5 (fresh runs of the final docs check; Windows Playwright from the docs
steward's run the same day):

| | Linux | Windows |
|---|---|---|
| typecheck (repo + templates) | clean | clean |
| vitest (node + ui) | 7641 passed, 39 skipped (246 files) | 7639 passed, 40 skipped (246 files) |
| python client tests | 330 run, 15 skipped | 330 run, 20 skipped |
| build | ok (7 of 7 PTY packages, 3.6 MB) | not run (a Linux-built bundle opened a ConPTY on real Windows, spec §11.5) |
| Playwright (36 spec files) | 230 passed (`--workers=3`, 5.9 min) | 229 passed, 1 skipped (the Linux-only sound-server check; `--workers=2`, 17.5 min) |

Every skip names its platform reason and has a counterpart on the other platform. No processes were left
behind (`ps`; `Win32_Process`; the e2e leftover guard).

**New dependencies (and why)**
- `@xterm/xterm` 6.0.0 + `@xterm/addon-fit` 0.11.0, `addon-search` 0.16.0, `addon-unicode11` 0.9.0,
  `addon-web-links` 0.12.0 (exact): the terminal renderer. Lazy-loaded on the first terminal: a separate
  391.9 kB chunk (102.4 kB gzipped) + 3.9 kB CSS; the main bundle grew 2974.4 → 3037.6 kB (935.2 → 955.5 kB
  gzipped) for the terminal glue and the launcher together.
- `@lydell/node-pty` 1.2.0-beta.15 (exact, an optionalDependency): Microsoft's node-pty 1.2 binaries as
  per-platform prebuilt packages — no compiler, no install scripts, Node-ABI independent, ConPTY on
  Windows. Upstream `node-pty` 1.1 has no Linux prebuilds (needs a compiler); the homebridge fork downloads
  per-ABI binaries at install time.

**Terminals (server: `src/server/terminal/`)**
- PTY sessions in the project root: `REST /api/terminals`, `DELETE /api/terminals/<id>`, the WebSocket
  `/ws/terminal/<id>?token=` (binary PTY bytes + JSON control: resize, replay start / end, exit, title),
  `ServerState.terminals`, `ProjectInfo.terminal`. The default shell is the login shell (`$SHELL -l`, else
  `/bin/sh -l`); on Windows Git Bash (never WSL's `bash.exe`), else PowerShell, else cmd. Shells get
  `HALUGRAPH_URL`, `HALUGRAPH_ROOT`, `TERM=xterm-256color`, and `LANG=C.UTF-8` when no locale is set.
- Backends tried lazily: `@lydell/node-pty` → `node-pty` → a stdlib python `pty` helper (Linux / macOS) →
  "unavailable" with every reason (the UI then shows the manual instructions).
- Sessions survive reloads: a 1 MiB replay buffer sent whole on attach between `replay start / end`
  frames (≤ 64 KiB each); ids `t<n>-<hex6>`, never reused across restarts; at most 8 running sessions
  (409) and 16 exited ones kept; OSC titles; several browser tabs per session; output flow control (the PTY
  pauses while a client has > 1 MiB unsent; a client stuck 15 s is dropped).
- The whole process tree ends with the tab and with the server (< 3 s): POSIX SIGHUP + SIGCONT, SIGKILL
  after 800 ms; Windows — list the console's processes, `taskkill /T /F` the tree, end the rest, then close
  the pseudo console, and an orphan sweep for what MSYS left suspended.
- Security: terminals are on only when the server listens on loopback (`--no-terminal` /
  `HALUGRAPH_NO_TERMINAL=1` turn them off; a non-loopback `--host` needs `--allow-remote-terminal`, which
  prints a WARNING; otherwise the CLI prints why they are unavailable, on stderr); TCP only (404 on the
  agent socket / pipe; never on the preview origin); a per-start secret token embedded in the UI page and
  required on every terminal route (403); 503 with the reason while unavailable.
- Packaging: `scripts/build.mjs` ships `@lydell/node-pty` and all six platform packages (3.6 MB) into
  `dist/server/node_modules/`, so wip builds open terminals without `npm install` (verified on Linux and
  Windows; the macOS packages ship but macOS is untested); other platforms' packages come from `npm pack` into a cache, checked against the lockfile's
  sha512 (`--no-pty` skips; `make-wip.mjs` refuses an incomplete set).

**Terminal UI (`src/ui/terminal/`)**
- Terminal tabs (`terminal:<id>`) in the bottom dock: `` Ctrl+` `` shows the terminal (or leaves it,
  inside one), `` Ctrl+Shift+` `` opens a new one, View → Terminal / New terminal. **The Agent panel moved
  to Ctrl+Shift+Y.**
- Inside a terminal every key goes to the shell — F5 does not compile, Ctrl+S does not save, Ctrl+P does
  not open quick open (checked with real key events in Chromium); leaving the page while a terminal has the
  keyboard asks first, because the browser never gives a page Ctrl+W.
- Themed from the app (dark / light, live), find (Ctrl+Shift+F), clickable links (project graph and node
  type paths open their editors), copy / paste (Ctrl+Shift+C / V; Ctrl+V and Ctrl+C-with-selection on a
  Windows server), right-click menu, a status strip, Restart, closing with a confirmation while a process
  runs, **Ended** tabs (with Restart) after a server restart.
- No garbage after a reload: xterm's answers to terminal queries found in the replayed output are dropped
  until xterm has parsed the replay.

**Agent launcher (`src/ui/launcher/`, `src/server/terminal/agents.ts`)**
- **Start agent** in the Agent panel, on Welcome, in the Preview's empty state, in the status bar and in
  tutorial step 10: **Claude Code**, **Codex** or **Manual instructions**, each with its state (*Ready ·
  2.1.285*, *Not installed*, *Needs an update*), the npm command to install / update, *Open a terminal* and
  *Check again*; the choice is remembered per project.
- The server finds `claude` / `codex` on its PATH (`where`-like on Windows: PATHEXT, quoted entries,
  `%VAR%`), reads `--version` (5 s, the whole tree killed on timeout; cached 10 s, `?refresh=1` looks
  again), flags the obsolete 2025 Codex (`0.1.x`: reads codex.md, no sandbox) with `npm i -g
  @openai/codex@latest`, and types `claude "Read AGENTS.md and strictly follow it."` into the login shell
  once its prompt is out — so the tab stays usable after the agent exits. On Windows PowerShell types
  `codex.cmd` (the `.ps1` shim fails under the default policy), Git Bash without npm's sh shim types
  `cmd //c codex.cmd` (bash cannot start a `.cmd` from a folder with a space).
- The launch follows the agent to *connected* (its `hello`), says after 25 s that it may be asking
  something in its tab, and explains the one-time trust question with Claude Code's real wording.

**Codex (`templates/project`, the client, the server's instructions)**
- New projects get `.codex/config.toml` (workspace-write sandbox, on-request approvals, network off) and
  `.codex/rules/halugraph.rules` (lets exactly the agent client out of Codex's sandbox, which blocks
  loopback and unix sockets) — checked with the real codex-cli 0.159.2 (`execpolicy check`, and end to end
  against a mock model: trusted → connected; without the rules → blocked; untrusted → read-only).
- AGENTS.md §12 Codex: `hello --name Codex`, `wait --timeout 280`, keep polling a running wait, never start
  a second one. The client recognises Codex's sandbox (`CODEX_SANDBOX_NETWORK_DISABLED=1`): exit 2 "cannot
  reach halugraph from inside the Codex sandbox" with a trust hint, instead of exit 3 and a 9-minute
  `ping --wait`.
- The server's `hello` and `timeout` instructions are agent-aware: Claude Code waits with the Bash tool's
  600000 ms timeout, Codex with `--timeout 280` and session polling; an unknown agent gets both rules.

**Notable review fixes** (each test-first and mutation-checked; details in the area PROCESS.md logs)
- Windows: deleting a terminal while a paste was still queued **crashed the server** (`write EOF`:
  node-pty's input pipe had no error handler).
- Windows: closing a Git Bash tab sometimes left frozen `git.exe`, `bash` or MSYS fork processes holding a
  hidden console forever (about once per e2e run) — fixed by the new kill order and the orphan sweep; a
  program a shell started with a console of its own now ends with the tab too.
- POSIX: jobs ignoring SIGHUP (`nohup`) outlived a server killed hard — a small reaper helper now ends the
  trees however the server dies (Windows: measured clean, the pseudo consoles close with the server).
- Input floods: a client sending 1 MiB frames in a loop grew the server by ~240 MB per 200 MiB, and a
  paste into a program that was not reading spun a CPU core — the server now pauses that WebSocket above
  1 MiB pending (memory stays ~2 MiB) and node-pty's retry backs off.
- A paste over 1 MiB was lost (one oversized frame; the server closed the connection) — the UI now sends
  ≤ 256 KiB frames cut between UTF-8 characters (2 MiB arrives byte-exact).
- Open pages kept a stale token after a server restart (403 on Restart / New terminal / launch) — a 403
  now re-reads the token from the server's page and retries once.
- `npm run dev` had no working terminals — a serve-only Vite plugin (`scripts/viteTerminalToken.mjs`)
  copies the backend's token into Vite's page.
- The token is only in pages served over TCP (not through the agent socket); a `--host` name counts as
  local only when every address it resolves to is loopback.
- Server stop with a terminal open on Windows: 1.6 s (it was 2.7 s): node-pty's helper no longer
  inherits the server's tsx / preload flags.
- Launcher: *Check again* really looks again; a refused launch (e.g. the 8-terminal cap) fails at once and
  says why; the trust note now says **Yes, I trust this folder** with the arrow keys (Claude Code 2.1.285
  selects *No, exit* first; 2.1.76 selected *Yes*) and Codex's *1. Trust and continue*; no accidental second agent from the
  one-click paths; *Do it for me* explains when it cannot start.
- Terminal screen reader mode (right-click menu / palette); stricter Claude version parsing; Windows PATH
  entries in quotes may contain `;`; PTY packaging works offline and fails fast.
- Graph editor (found by the Windows e2e run): Esc during a right-drag from a port, then the release, no
  longer opens the canvas menu (Windows fires `contextmenu` on release).

**Tests and harness**
- Real-PTY tests for every backend and shell on both OSes (kill and orphan checks with `ps` /
  `Win32_Process`), REST / WebSocket / security through a real server, `cli.test.ts` hard-kill tests, the
  typed launch line through real sh, bash, zsh, cmd, PowerShell and Git Bash.
- e2e: `terminal.spec.ts`, `terminal-real-use.spec.ts` (fast typing, a 2 MiB paste, vim / less, mouse
  reporting, a resize storm, two tabs, Ctrl+C / D / Z, a server restart with the page open, 50 terminals
  without leaks) and `launcher.spec.ts` with **fake agent CLIs** (`e2e/fake-agents/`, `startProject({
  fakeAgents })`, `HALUGRAPH_AGENT_PATH`).
- The e2e run fails when anything a test started outlives it (a ledger of launched servers checked at
  teardown, including terminal children and orphaned Windows pseudo consoles).
- `e2e/parent-watch.mjs` acts on the main thread only: node-pty reads ConPTY output in a worker thread
  that inherits `--import`, and the preload had been exiting it — every terminal of a test server stayed
  blank on Windows.

**Documentation**
- Spec §11 rewritten as implemented (terminal panel, sessions, protocol, security, PTY backend and
  packaging, agent launcher, Codex, measured platform facts, tests); *(M5)* notes in §2 (`.codex/`),
  §5.1 (`--no-terminal`, `--allow-remote-terminal`, `HALUGRAPH_NO_TERMINAL`, the stderr lines), §5.2–§5.4
  (terminal routes, token, WebSocket), §6.1 / §6.2 (Codex sandbox exit 2, agent-aware waiting), §7 (tabs,
  launcher placements, keys), §9 and §10. `docs/architecture.md` has a Terminal layer with its flows; the
  shared types' JSDoc now states the real session ids, replay framing and limits.
- User guide: a new page *Terminal and agent launcher* (`docs/user/terminal-and-agents.md`); keyboard &
  mouse has the terminal keys and the Agent panel's new Ctrl+Shift+Y.

**Known gaps carried into M6+**
- Any local process that can reach the TCP port (another user on a shared machine included) can read the
  terminal token from `GET /`; a stronger secret (out-of-band, or a peer-uid check, which would break the
  Windows-browser-to-WSL setup) needs a product decision.
- The Codex allow rule trusts `tools/cmd/halugraph-client`, a file the sandboxed agent could edit (AGENTS.md
  forbids it; nothing technical prevents it).
- Windows: pasted input reaches a program at ~6–7 KB/s under ConPTY; Git Bash sometimes loses the first key
  after a resize, or a Ctrl+C while a program waits for input (press it again); typed emoji arrive as
  U+FFFD in Git Bash (always) and Windows PowerShell (sometimes). A server killed hard on Windows runs no orphan sweep.
- The launch types the bare CLI name: a login shell whose profile changes PATH could run another copy than
  the one detected. An agent CLI that exits while its shell stays (e.g. *No, exit* at the trust question)
  is visible only as "no hello after 25 s".
- No real Claude Code or Codex session with a real model was run (fake CLIs and a mock model); Codex on
  Windows, macOS, and real-key capture in Chrome / Edge on Windows and macOS are untested.

### M4 — Windows support

halugraph now runs on Windows (10 and 11; verified on Windows 11) as well as Linux: the server, the CLI, the web UI, the agent client,
the project template and the compile procedure, with Claude Code working in Git Bash. Everything was built
test-first and verified on **real Windows** (Windows Node 22.20, Git for Windows 2.44, Python 3.11) through
WSL interop with the new `scripts/win-test.mjs`. Spec §10 describes it as implemented; the contract changes
are marked *(M4)* throughout `docs/spec.md`. Test status at the end of M4 (fresh runs):

| | Linux | Windows |
|---|---|---|
| typecheck (repo + templates) | clean | clean |
| vitest (node + ui) | 6814 passed, 24 skipped (219 files) | 6836 passed, 13 skipped (219 files) |
| python client tests | 321 run, 15 skipped | 321 run, 20 skipped |
| Playwright | 197 passed | 196 passed, 1 skipped (a Linux-only sound-server check; an earlier run of the day) |

Every skip names its platform reason and has a counterpart test on the other platform.

**Transport, process and launchers (`src/server`, `bin/`)**
- The agent socket on Windows is the named pipe `\\.\pipe\halugraph-<hash>` (the root lower-cased first, so
  every spelling of a folder is one pipe and one start lock); a taken pipe name → TCP only. Its access rules
  (others may only read, which cannot send a request) are pinned by a Windows test. The python client uses
  TCP on Windows.
- `ProjectInfo.platform` (the server's `process.platform`) in `GET /api/project`, the state, the WebSocket
  state and the `hello` answer.
- Ctrl+C, Ctrl+Break and closing the console window stop the server gracefully on Windows; a stop after
  the terminal is gone no longer crashes on EPIPE (also on POSIX). `halugraph stop`, `scripts/dev.mjs` and
  the test harnesses stop servers with `POST /api/shutdown` there.
- `bin/halugraph.cmd` for cmd.exe / PowerShell (also in wip builds, whose README has Windows lines); the
  server bundle built on Linux runs on Windows Node.
- The “Start your agent” line is written for the shell halugraph was started from, with the same functions
  as the UI's connect card (`src/shared/shellCommands.ts`): `cd /d "…" && claude` in cmd.exe,
  `Set-Location -LiteralPath '…'; claude` in PowerShell, `cd '/c/…' && claude` in Git Bash, each naming
  its shell. `halugraph init`'s `Start it with:` line quotes the root for that shell too, and so does the
  “Compile … is waiting for an agent” warning (it printed the POSIX `cd '…' && claude` on Windows).
- Ports on Windows: halugraph no longer takes over another program's port (Windows lets a program bind
  127.0.0.1:P while another listens on 0.0.0.0:P — now a port where something answers counts as busy), and
  ports in Windows' excluded ranges (Hyper-V / WSL / Docker) are skipped, or explained with the `netsh`
  command when given explicitly.
- `--open`: `$BROWSER` lists use `;` on Windows and may quote a path with spaces; `%` in the URL can no
  longer expand as a cmd.exe variable.
- `scripts/dev.mjs` works on Windows (Vite no longer hangs on a shared piped stdin).

**Filesystem, git and watching (`src/server`)**
- Saves retry while antivirus, the indexer, an editor or a sync client holds a file for a moment (≈ 2.8 s
  at most). A file still held → 409 “another program is holding the file” with a hint instead of a 500
  “internal error” (POSIX permission problems and read-only file systems → 500 with a hint).
- A graph file with the read-only attribute is saved on Windows as on Linux / macOS, and stays read-only.
- Folder removals retry as a whole with a bound (Node's own `fs.rm` retries grow exponentially with the
  folder depth: a locked folder could have hung the server's start-up clean-up).
- chmod is a no-op on Windows; `tools/cmd/*` is committed as executable (100755) even from Windows.
- Path checks are case-insensitive on Windows and understand both separators, drive letters, UNC paths and
  `\\?\`; `:`, `\` and (on Windows) trailing dots / spaces never reach the disk.
- Graphs and node types are found by their exact spelling: deleting `Main` can no longer delete `main` on
  a case-insensitive disk (seen on Windows; macOS had the same exposure).
- The project root is shown with its on-disk letter case and an upper-case drive letter on Windows; subst
  and mapped network drives keep their letter.
- **Names Windows cannot store** (`con`, `aux`, `nul`, `com1`, `lpt1`, … also `aux.v2`, or a name ending in
  a dot) are refused when a graph or node type is created or renamed — 400 from the server, a clear message
  in every UI dialog — on every platform, so a project made on Linux / macOS always opens on Windows.
  Existing files keep working.
- git: saves no longer fail under `core.autocrlf=true` + `core.safecrlf=true` (also on Linux); long paths
  (> 260 characters) work with Git for Windows; unicode names are never quoted.
- New projects get a `.gitattributes`: LF everywhere, CRLF for batch files, attachments and media binary.
- The watcher polls automatically for projects on network shares, mapped drives and WSL paths opened from
  Windows. Fixed: an own delete + re-create could be reported as an external delete.
- Seeded compile folders work without the Windows symlink privilege (links become copies / junctions); a
  compile folder a program is working in gives “could not be deleted … close it and try again”.
- A refused upload's 413 now reaches the client on Windows (it was a connection reset): the rest of the
  body is drained first.

**Security**
- Static files are served under their one real name: on Windows `/preview/<id>/ENV~1` returned `.env`
  (8.3 short names) and named streams (`index.html:hidden`) were readable. The preview listener and the UI
  now refuse short names, streams, trailing dots, device names and junctions (`staticGuard.ts`);
  `/api/assets` was already safe and is now tested for every alias.

**Agent client and project template (`templates/project`)**
- `tools/cmd/halugraph-client` launches itself: its first lines find a working python 3.8+ (`$HALUGRAPH_PYTHON`,
  python3, python, `py -3`; the Microsoft Store stub is skipped; exit 127 with a hint when there is none),
  and in Git Bash it converts paths and keeps message text literal (Git Bash rewrote `"/preview/latest"`
  into `C:/Program Files/Git/preview/latest`). `tools\cmd\halugraph-client.cmd` covers cmd.exe / PowerShell.
  Every documented command is unchanged.
- On Windows the client talks TCP, writes UTF-8 on any console code page, ends a blocking `wait` at once
  on Ctrl+C / Ctrl+Break (130) and detects a stale instance.json without killing anything.
- AGENTS.md §11 (Windows) and compile.md send the agent to Claude Code's **Bash tool** (Git Bash): its
  PowerShell tool breaks `cp a b dir/`, `diff`, `grep` and `node -e` quoting. `.claude/settings.json`
  pre-approves `python tools/cmd/halugraph-client *` and the client in the PowerShell tool.
- The compile procedure runs verbatim in Git Bash with Windows Node (tested on real Windows, including a
  real `npm install` of the agent toolchain); a test guards against `/`-leading arguments MSYS would
  rewrite. The two documented TS7016 fixes are now tested.

**Web UI (`src/ui`)**
- The Agent connect card, Welcome, Preview and the tutorial's connect step write the terminal commands for
  the server's computer; on Windows you pick PowerShell (default), Command Prompt or Git Bash, remembered in
  the browser, with quoting that survives spaces, `&`, `%`, apostrophes, typographic quotes, `$` and
  non-Latin letters (checked in the real shells).
- Compiles → Copy folder path uses backslashes on Windows.
- The Windows shell buttons' accessible names contain their visible labels (“Command Prompt (cmd)”).

**Repository and tests**
- `.gitattributes` for the repo (LF everywhere, CRLF for `*.cmd` / `*.bat` in any letter case, binary
  media), and `scripts/repo-hygiene.test.ts`: no case-only path or module collisions (the UI's
  `NodeReference.tsx` next to `nodeReference.ts` broke `tsc` on Windows — the model is now
  `nodeReferenceModel.ts`), no Windows-illegal or device names, paths under 200 characters, line endings as
  declared.
- `scripts/win-test.mjs` (run any command on real Windows from WSL, one checkout per key) and
  `scripts/test-py.mjs` (`npm run test:py` with a probed python, also on Windows).
- The test and e2e harnesses work on Windows: detached watched servers (Node's kill-on-close job object),
  real console Ctrl+C / Ctrl+Break, `taskkill`, bounded temp-folder removal, test ports below the ephemeral
  range.
- e2e browsers use a fake sound output (`--disable-audio-output`; a stalled PulseAudio delayed `playing`
  by 5 s); the 2000-stroke sketch test measures main-thread CPU instead of frame times; a failed test
  whose page lost the app's own files names them; `cpuMs` measures correctly on Windows' 15.6 ms thread
  clock.

**Documentation**
- README: a Windows quick start for Command Prompt and PowerShell (`npm.cmd` there, because Windows'
  default setting refuses PowerShell's `npm` script; the profile folder quoted, so a user name with a space
  works).
- User guide: a Windows section in Getting started (install Node, Git for Windows, Python and Claude Code;
  start halugraph from PowerShell, Command Prompt or Git Bash with the real startup lines; connect Claude
  Code with the connect card's shell buttons) and Windows troubleshooting (script policy, `python3` opening
  the Microsoft Store, WSL's `bash` vs Git Bash, the agent in PowerShell, files held by antivirus or sync
  clients, OneDrive folders, long paths, firewall / SmartScreen, reserved ports, names Windows refuses,
  “Terminate batch job”, exit 127 / `HALUGRAPH_PYTHON`); the agent page covers Git Bash, the `.cmd` client
  and UTF-8 in Windows PowerShell 5.1. The FAQ no longer sends Windows users to WSL.
- `src/ui/panels/docs/windows.test.ts` keeps the quoted start lines, connect-card commands and Windows
  messages identical to the product's; `scripts/doc-commands.test.ts` requires every documented
  `%USERPROFILE%` / `$env:USERPROFILE` argument to be quoted (docs and the wip README generator).

**Known gaps carried into M5+**
- macOS is still untested, and Windows 10 was never run (only Windows 11). No live Claude Code session was run on Windows (the permission rules and the
  procedures were checked by running the documented commands in Git Bash and PowerShell).
- Under heavy parallel load on Windows, `fs.watch` events can reach halugraph seconds late (the watcher
  tests allow 25 s there), and in one full run a watcher wait timed out although the raw events had
  arrived; lost events (a ReadDirectoryChangesW overflow) are not detected — `--poll` is the workaround.
- A network share owned by another Windows user may be refused by git (“dubious ownership”): add it to
  git's `safe.directory`. Not verified: `LongPathsEnabled=0` machines with a project root over 260
  characters, a second Windows user against the pipe, the real Microsoft Store stub, an interactive
  mintty Ctrl+C, a folder case-rename while Explorer holds the old folder.
- One client call through Git Bash costs 0.6–1 s on Windows (MSYS spawn + interpreter probe; setting
  `HALUGRAPH_PYTHON` saves ~0.4 s). cmd.exe asks “Terminate batch job (Y/N)?” after Ctrl+C in the `.cmd`
  launchers (inherent to batch files).
- On POSIX the preview listener still follows symlinks inside a build folder (unchanged; whatever writes
  the build already runs code on the machine). Remote (SMB) clients are not rejected by the pipe (they face
  the same access rules).
- `net::ERR_NO_BUFFER_SPACE` (a starved Windows machine) failed one e2e test in five full Windows runs; the
  fixture now names such environment failures.

### M3 — node attachments

Any node can now carry files. **Reference** attachments show the agent what the artist means (a layout
sketch, a screenshot of an app they like, a mood board, an example sound); **embedded** attachments ship
inside the generated app (the sample a `media/audio` node plays, the picture of a `media/image` node, a CSV,
a font). Spec §12 describes it as implemented, with the deviations from the plan; the contract changes are
marked *(M3)* throughout `docs/spec.md`. Test status at the end of M3 (fresh runs): typecheck clean (repo + templates);
vitest 205 files, 6327 passed + 1 skipped; python 244; Playwright 195/195 (33 spec files, `--workers=3`).

**Shared model (`src/shared`)**
- `attachments.ts` (+ internal `attachmentRules.ts`): content-addressed asset names
  (`assets/<sha256[0:16]>-<name>`, `sanitizeAssetName` keeps any script, caps at 80 characters and 200
  bytes, is idempotent), a strict `isAssetPath`, `attachmentKind` (sketches, MIDI as a plain file),
  `acceptsMime` / `defaultAttachmentRole`, `suggestAttachmentName` (numbering before the extension:
  `shot 2.png`), the ops `addAttachments` / `updateAttachment` / `removeAttachment` / `moveAttachment`,
  `nodeTypeForMime` (the node a dropped file creates: most specific pattern, a catch-all never claims a
  drop), `referencedAssets` / `unusedAssets` / `looseAssetKey`.
- Graph YAML key `attachments` (after `outputs`; items `file, name, role, mime, description`) and the node
  type hint `attachments: {accepts, role, hint}`, both round-trip and coerce like the reader. Names are
  unique by the runtime's key (trimmed, NFC, ignoring case).
- Validator codes `invalid-attachment-path`, `duplicate-attachment-name`, `missing-attachment`,
  `attachment-role-mismatch`, `unused-asset`; YAML codes `yaml-invalid-attachments`,
  `yaml-invalid-attachment`, `yaml-invalid-attachment-role`, `yaml-invalid-attachment-hint`. Attachment
  diagnostics carry the new `Diagnostic.attachment` (the name).
- Copy / paste, duplicate and extract to subgraph carry attachments; the invariants suite runs 31 op kinds.
  The resolver lists attachments with size, dimensions and duration and leaves out invalid paths.

**Server (`src/server`)**
- `PUT /api/assets?name=` streams raw uploads (the one non-JSON mutation; CORS-safelisted content types →
  415) into `agents/tmp/`, hashes and sniffs them (`assetSniff.ts`: images, SVG / HTML / XML, PDF, fonts,
  archives, audio and video with pixel size and duration) and stores them content-addressed and
  deduplicated. 50 MB limit per file (`--max-attachment-mb`, `HALUGRAPH_MAX_ATTACHMENT_MB`,
  `ProjectInfo.maxAttachmentBytes`) → 413; a full disk → 507; stale temp files of dead servers are swept.
- `GET /api/assets` (with `referencedBy`), `GET|HEAD /api/assets/<file>` served inert: `nosniff`, a CSP
  sandbox for everything except raster images, audio, video and fonts, ETag, immutable caching, Range.
- `POST /api/assets/cleanup` removes unused files in one commit of exactly those paths; a used file → 409
  `is still used`, one a broken graph file mentions → 409 `may still be used`.
- Saves commit the attachment files the saved graphs reference and leave unreferenced uploads untracked;
  compile snapshots copy the referenced files to `input/assets/`; the watcher follows `assets/`; the compile
  instructions explain references and embeds; `ServerState.assets` / `AllResponse.assets` are live.

**Web UI (`src/ui`)**
- Inspector → **Attachments**: thumbnails, waveforms, rename, Reference / Embed, descriptions, reorder
  (Alt+↑/↓), replace, download, remove; add by picker, drop, Ctrl+V, **Record audio**, **Take photo** and
  **Sketch…**; upload progress with cancel; files over the limit refused before uploading; a warning above
  10 MB.
- **Sketch pad**: pen with stylus pressure and smoothing, marker, eraser (whole strokes or rub out), line,
  arrow, rectangle, ellipse, text, select / move / recolour, 8 colours + any colour, undo / redo, five paper
  sizes, white / dark / transparent paper, a background to trace (paste, drop, the node's pictures). Saved
  as `<name>.sketch.png` — a PNG the agent can see — with the editable strokes in an iTXt chunk, so **Edit
  sketch** reopens them; **Draw over it…** turns any picture into a new sketch. Keys work on any keyboard
  layout; Ctrl+S / Ctrl+Enter save the sketch; the pad is a modal key scope (F5 / Ctrl+S never reach the
  project or the browser); it stays smooth with thousands of strokes.
- **Viewer**: zoomable lightbox, audio with waveform, video, PDF (with Open in new tab / Download), CSV
  table, JSON, text; ←/→ through a node's attachments; Replace file… for a missing one.
- **Canvas**: paperclip badge with a count, a thumbnail of the first image or sketch (toggle *Show
  attachment thumbnails*), inline play buttons (one sound at a time across the app), comment stickies
  showing their screenshot; drop files on a node to attach them or on empty canvas to create matching
  nodes; Ctrl+V pastes a screenshot into the selected node or as a sticky; node menu items for attaching,
  sketching, recording, photos, opening and drawing over attachments.
- Problems: **Open** on attachment problems, **Clean up…** on unused files. File → **Clean up unused
  attachments…**. A window-level guard keeps a file dropped outside every target from replacing the app.
- Store: `assets`, `noteAssets`, `forgetAssets`, `beginAssetGesture`, `isPendingAsset`; events
  `openAttachment`, `openSketch`; `workbench.onEditorOpened`; modal key scopes in the keybindings.

**Project template & agent**
- hlg-runtime **2.1.0** (additive): `ctx.attachment(name)` / `ctx.attachments`, `NodeAttachment`, meta read
  from own properties only.
- `process/compile.md`: open every reference picture, sketch and PDF with the Read tool (and record it in
  plan.md's Attachments table), ask about decisive undescribed sounds, copy embeds to
  `app/public/assets/<nodeId>/`, sweep stale embeds, check them in the build; `review.md` rows for every
  attachment code and `undescribed-attachment`.
- Eight node types carry an attachment hint (media/audio|image|video, data/file|csv|json, graphics/shader
  embed; output reference). `.claude/settings.json` keeps `assets/` read-only for the agent.
- New example `graphs/examples/sketch-to-app.yml`: a hand-drawn layout sketch (reference) and a chime
  (embed), generated deterministically by `templates/example-assets.ts`; `assets/README.md` explains the
  folder to artists.

**Tests**
- New e2e specs: `attachments`, `attachments-capture` (fake media devices), `attachments-flows`,
  `attachments-finish`, `attachments-journey` (the whole attachments journey with the real mouse and
  keyboard, a fake agent shipping the WAV and the Preview playing it), `graph-attachments`,
  `server-assets` (upload and serving security in real Chromium), `sketch`, `sketch-keys`, `sketch-tools`
  (an independent PNG decoder, CDP pen pressure).
- `templates/compile-procedure.test.ts` compiles the real example with the documented commands (the embed
  ships byte for byte, the sketch never; a replaced embed is swept).

**Notable fixes from reviews and integration**
- Data loss: Clean up deleted files that a graph file with YAML errors attaches, files referenced in
  another Unicode form or letter case, and files an unsaved edit attached again while the dialog was open;
  a save could commit an upload that landed during it (now a deterministic barrier in the test too).
- Security: the resolver passed `../../` attachment paths to the agent; hand-edited names could forge
  message lines; hlg-runtime read attachment meta through the prototype chain; asset error answers were
  cacheable with the asset's type; a crafted sketch file hung the tab (a stroke id of 1e20) or threw
  outside the PNG error type.
- Drops: plain text and Office / zip files became CSV parsers or shipped embeds (now reference comments);
  MIDI became an unplayable `media/audio` embed; fonts and 3D models go to `data/file`, which accepts any
  file last (`*/*`) without claiming drops.
- Sketch pad: global keys leaked from its popups and margin (Ctrl+S saved the project, F5 could reload the
  page); focus slipped behind the pad while it opened; keys did nothing on non-Latin layouts; Esc
  mid-stroke lost the stroke; "Draw over" replaced the picture instead of adding a sketch; focus fell to
  `<body>` after saving (Ctrl+Z did nothing).
- UI: a file dropped outside a target navigated away from the app (dockview cancels drags without taking
  them); one-sound-at-a-time did not cover the viewer and the recorder; Problems flashed `unused-asset`
  during uploads and contradicted Clean up during unsaved edits; Enter / Space on node buttons ran canvas
  commands; pasting a screenshot with several nodes selected pasted stale nodes; opening an already-open
  graph lost the keyboard; durations under a second read `0:00`; a missing sound still showed a play
  button.
- Server: a large streamed upload over the limit hung instead of answering 413; short writes and full
  disks; stale upload temp files; `maxAttachmentBytes` was never sent.

**Known gaps carried into M4+**
- A PDF under the CSP sandbox may render blank in Chromium's frame (Open in new tab / Download offered;
  headed Chrome not verified). MP3 durations without a Xing / VBRI header are estimates; a MIME type known
  only from the declared type reads as `application/octet-stream` after a restart.
- The UI's `unused-asset` still lists a file only a graph file with YAML errors mentions (the server
  refuses to delete it). An NFD reference to an NFC file is `missing-attachment` on Linux. No validator
  check for malformed `accepts` patterns (a proposed `node-type-invalid-accepts`).
- A clean-up in one tab racing an upload of the same bytes in another can leave a missing attachment.
- No mouse drag-to-reorder of attachments; no zoom / pan in the sketch pad; the Problems row buttons are
  mouse-only.
- The agent-side procedure (Read tool on references, `ask` for undescribed sounds) was run by hand with
  the documented commands, not by an autonomous Claude Code session. Not verified on macOS / Windows.

### M2 — web UI

The whole web UI is built on the M1 foundation: artists can patch, describe, save, compile and preview
without leaving the browser. Generated apps are TypeScript, and previews run on their own origin. The
contract changes are recorded in `docs/spec.md` (marked *(M2)*). Test status at the end of M2 (fresh
runs, including the seeded-compiles addendum): typecheck clean; vitest 174 files, 5243 passed + 1 skipped;
python 244; Playwright 143/143.

**Graph editor (`src/ui/editors/graph`)**
- @xyflow/react canvas controlled from the store: node looks for every special type, problem badges,
  port tooltips, wires coloured like their source, shared node type icons and colours.
- Every §7.3 gesture: right-click vs right-drag (4 px), middle / right-drag pan (also from nodes and wires),
  new wires, wire-end re-assign, Shift / right-drag bulk rewire with ghost wires, quick-add on double-click
  and on a dropped wire (auto-wired), Library / Explorer drops with a drop frame, context menus (also from
  the Menu key / Shift+F10), canvas keys incl. Alt+arrows to walk between nodes.
- Toolbar (undo / redo, add, fit, tidy up, snap, minimap, Source view in CodeMirror, Compile this graph),
  clipboard as YAML, Ctrl+G extract as one undo step, selection that follows renames through undo / redo.
- **Custom ports** (spec §7.3): a `+` after the last port of each side — click to add and name a port, or
  drop a new wire, a wire end or a bulk rewire on it for a named, described and wired port (one undo step
  each; subgraph nodes mirror the port into the called graph in the same step). Dashed ring, description
  tooltip, port menu (Edit name & description…, Add to node type defaults). Resolved graphs mark them
  `custom: true`.
- First open of a graph: fit, but never below zoom 0.6 (wide graphs open at their left edge); nodes added
  without a drop point land in view; Fit view keeps clear of the minimap.

**Inspector** — node / multi-selection / graph views: action editor with Write / Preview and counts, live id
check with a one-click fix, label, ports editor (defined and custom groups, descriptions, wire chips,
reorder), freeform fields, subgraph target with New graph… and Sync ports, graph port names, notes,
“What this node type does”, Ask the agent; align / extract / delete for selections; description, main
graph, Compile this graph and top problems for the graph; Enter / F2 / Esc keyboard loop with the canvas.

**Panels**
- Explorer: graph and node type trees with folders, inline create / rename, drag to move (also folders),
  context menus, reveal usages, problem counts, New app graph.
- Library: ranked search, categories, Recent, hover cards, right-click menu, drag or Enter to add.
- Problems: grouped keyboard tree, filters, navigation, dismiss / clear, Ask agent to fix.
- Agent: presence, connect card, statuses, open questions, a timeline with answered dialogs, a composer
  with quick prompts.
- Preview: build selector, device presets, auto-reload, building banner, copy / open URL.
- Compiles: states, progress, live durations, filters, Preview / open / Cancel / copy folder.
- History: commits by day with HEAD marker and copyable sha. Welcome: editable project name and
  description, quick actions, how-it-works, examples gallery, recent compiles.
- Node type editor: form with a live node preview, CodeMirror markdown fields, default ports, usages, Add
  to graph, a YAML tab with inline diagnostics (repairs broken files), per-type undo.
- Docs panel: the bundled user guide (13 pages in `docs/user`) with search, anchors, back / forward and a
  generated Node reference. Keyboard shortcuts dialog (Ctrl+/): searchable, every command, key and gesture.
- Interactive tutorial (13 steps) in a scratch graph `tutorial`, with a non-blocking spotlight card,
  “Do it for me”, resume after reload and a first-visit invitation.
- Store: `updateGraphs` (one undo step over several graphs), `extractGraph`, `markForRewrite`,
  `onBeforeSave` / `flushPendingEdits` (Ctrl+S while typing saves what is on screen), case-insensitive name
  checks everywhere. Commands: File → New app graph…; F5 always compiles the main graph, “Compile this
  graph” buttons compile theirs (`compileGraph`).

**Server (`src/server`)**
- Security: previews are served from their own origin, a second port of the same server
  (`--preview-port` / `HALUGRAPH_PREVIEW_PORT`; default the first free port after `--port`; 5th startup
  line `halugraph: previews on <url>`). The API origin redirects `/preview/*` there (keeping the host name)
  and refuses requests and WebSocket upgrades from it; Fetch Metadata blocks no-cors requests from other
  origins; `Cross-Origin-Resource-Policy: same-origin`; the UI cannot be framed by other origins.
- `/preview/latest/` serves the last succeeded build directly, so it never 404s while `build/latest` is
  swapped.
- API writes (`PUT` / `DELETE` of graphs and node types) reach the UI as exactly one `files` message.
- Case-only name collisions (also folders) → 409; `POST /api/compile` with an empty graph compiles main; a
  partial `hlg` in a save is merged into `.hlg`; typed additive responses in `api.ts`.
- Stale-instance probes only contact this machine; deep UI paths redirect to `/`.
- `--poll` / `--no-poll` / `HALUGRAPH_POLL` force watcher polling.
- Presence: only an agent that said `hello` (or waits) counts; a user's own `ping` / `graphs` in a terminal
  no longer shows the agent as working.
- The compile event tells the agent to type-check with tsc before building.

**Project template & client**
- The generated app is TypeScript: strict `tsconfig.json`, typed `hlg-runtime.ts` 2.0.0 (typed ports,
  `ctx.listen` infers events of any Web API target), a type-check step (compile.md Step 8) with a table of
  real tsc / Vite errors, TS conventions (compile.md §4.4), the hello-button reference compile in `.ts`.
- `halugraph-client ping --wait S` waits for halugraph to come up (AGENTS.md uses it instead of `sleep`);
  AGENTS.md no longer makes the agent read the 38 KB client reference at startup.
- Example graphs re-laid out so no nodes overlap; template docs describe previews on their own origin.
- Custom ports: AGENTS.md / compile.md / node-authoring.md say how to implement and when to promote them.

**Tests & tooling**
- `scripts/screenshots.mjs`: visual QA of every panel, state and tutorial step in dark and light against
  a real server.
- `cpuMs` (best-of-N thread CPU time) for performance budgets, so they hold on a loaded machine.
- Servers started by tests stop by themselves (and remove their temp project) when the runner dies, even
  by SIGKILL (`e2e/parent-watch.mjs`, `src/server/testSpawn.ts`).
- `PW_OUTPUT_DIR` / `--output` for parallel Playwright runs; the `hlg` fixture dismisses the tutorial
  invitation (opt out with `test.use({ tutorialInvitation: true })`); `e2e/harness.spec.ts`.
- New e2e specs for every panel, plus `journey.spec.ts` (the whole artist journey with the real mouse and
  keyboard) and `tutorial-real.spec.ts` (all 13 tutorial steps at desktop and laptop size).
- `@codemirror/language`, `@codemirror/lint` and `@lezer/highlight` are direct dependencies.

**Notable fixes from reviews and integration**
- Server: a generated app could still send no-cors requests to the API; the UI could be framed
  (clickjacking); echo suppression swallowed real external reverts and deletes, and reported phantom
  changes for the server's own in-flight writes; Ctrl+C right after `listening on` killed the server
  without cleanup; `halugraph init` in an existing repository swept the user's pending work into its commit;
  case-only renames dropped out of git under `core.ignorecase` (macOS / Windows); a busy main port could
  take the explicit preview port.
- Canvas: a drag with a pause was two undo steps; dragging many nodes re-rendered every node body; Shift+drag
  bulk rewire added the node to the selection; ports under a raised wire could not be wired; nodes added on
  small canvases landed off-screen or under the minimap; the first click after a port menu was ignored; a
  drop on `+` that revived a dangling link did nothing; the `+` handles made wire drags on big graphs ~40%
  slower (now dimmed through colours, not opacity).
- Inspector / node type editor: colour keywords like `tomato` crashed them (and raw colours could inject
  CSS); broken YAML files could not be repaired; built-in types could be deleted from the editor.
- Panels: the Agent timeline stopped following at the 500-line log cap; Preview reloaded the app on device
  switches and whenever its tab was hidden; toasts covered the tutorial card and the Compiles row actions;
  light-theme status colours were below WCAG AA; sticky headers hid the active row during keyboard
  navigation.
- Tests: wall-clock performance budgets flaked under load; a leaked add-node timer crossed UI tests;
  orphaned e2e servers outlived their runner.

**Addendum — seeded compile folders and deleting compiles** (spec §5.6 “Seeded compile folders”)
- A new compile starts from the previous successful compile's app: the server copies its `app/` — sources,
  config, lockfiles, `node_modules` and the Vite / TypeScript caches, not `dist/`, logs or temp files — into
  the new compile's `app/` in the background (`src/server/seedCopy.ts`). It clones copy-on-write where the
  file system supports it, never hard-links, and recreates symlinks as symlinks without following them.
  `POST /api/compile` still answers at once; the record carries `preparingFrom` and the status bar says
  *Preparing <id> from <previous>…*; the agent's `compile` event is queued after the copy, with
  `seededFrom`. Cancel during the copy, a failed copy (a `seed-copy-failed` warning, the compile goes on
  unseeded), shutdown during the copy and the restart after it are handled.
- `previous` is now the latest successful compile of the **same graph** (else of any graph), and “latest”
  means *finished last* everywhere, like `/preview/latest/` (M1's `previous` was the newest request).
- `process/compile.md` Steps 6–7: a seeded app is updated in place — keep the reused modules, delete stale
  modules and wiring files with a documented `node -e` one-liner, re-copy the template files only when
  `HLG_RUNTIME_VERSION` changed. `templates/compile-procedure.test.ts` runs these commands verbatim on an app
  seeded by the real copy code.
- `DELETE /api/compiles/<id>` and, in the Compiles panel, **Delete compile** (per row) and **Delete old
  compiles…** (keeps the newest N successful builds, default 5). The latest build, active compiles, a
  compile being copied and the compile an active compile builds on are refused with a reason.
- Contract (additive): `CompileEvent.seededFrom`, `CompileRecord.seededFrom`, `CompileRecord.preparingFrom`,
  `CompileDeleteResponse`; diagnostic code `seed-copy-failed` (Appendix A.3).
- Review fixes: a delete could race a new compile's seed choice or an agent resuming an interrupted
  compile; the compile an active compile builds on could be deleted (also by “Delete old compiles…”); a
  request in flight during shutdown still started its copy; a top-level `dist` symlink was copied; the copy
  of a 100k-file folder stalled the event loop for 0.7 s and used +340 MB (now a bounded worker pool:
  under 2 ms, +5 MB, about twice as fast); an undeletable leftover folder stopped the server from
  starting; the toolbar read “Delete oldcompiles…”.
- Docs and tests: the client reference now says that `graph --resolved` marks custom ports with
  `"custom": true`; e2e specs no longer dismiss the tutorial invitation themselves (the fixture does).
- Test status after the addendum (fresh runs): typecheck clean; vitest 174 files, 5242 passed + 1 skipped; python 244;
  Playwright 143/143 (23 spec files, `--workers=3`).

**Known gaps carried into M3+**
- Other subgraph nodes calling the same graph are not synced when one of them gets a `+` port (they show
  the mismatch warning with Sync ports). “Add to node type defaults” is not a graph undo step.
- Wire drags on very large graphs (200 nodes at fit zoom) are slow inside xyflow (~45 ms per move).
- The `+` handle and ports have no Tab stop (keyboard: node / port menus). Ports reorder by buttons only.
- With `--host 0.0.0.0` `previewBaseUrl` names 127.0.0.1 (the UI swaps in its own host); all builds of a
  project share one preview origin.
- The Explorer has single selection only; Problems, Compiles and Explorer are not virtualized.
- Old compiles are deleted only by hand (Compiles panel), and the bulk delete does not show the disk
  space it frees. Seed copies are only tested on ext4 / WSL2 (copy-on-write never actually ran; btrfs,
  XFS, APFS untested), and the stale-module one-liner and symlink creation were not run on Windows. The
  *Preparing…* row has no e2e test (it needs a deliberately slow copy).
- Not verified on macOS / Windows (Windows is M4) or with a real Claude Code session running the
  TypeScript compile procedure end to end.

### M1 — headless core + UI foundation

Everything below the graph editor works end to end: a project can be created, served, edited through the
API, saved into git and compiled by an agent speaking the protocol. The contract changes are recorded in
`docs/spec.md` (§2–§7, Appendix A). Test status at the end of M1: 2861 vitest + 217 python + 5 Playwright
tests green; typecheck clean.

**Shared model library (`src/shared`)**
- YAML parse/serialize for graphs, node types and `.hlg` that never throws (diagnostics with line/column),
  keeps unknown keys at graph, node and port level (`Port.extra`, `PortSpec.extra`), keeps scalars' exact
  source text and round-trips (`parse(serialize(x))` deep-equals `x`).
- Deterministic, canonical output: fixed key order, `|` blocks for multi-line text, and double quotes for
  strings a YAML 1.1 reader (PyYAML) would misread (`yes`, `y`, `0x10`, dates …).
- Canonical links: `#index` whenever a port name would not resolve back to the same port; port names are
  trimmed; `__proto__` is reserved as a name segment and node id.
- Immutable graph operations that keep links symmetric and canonical and return the same reference on a
  no-op: bulk rewire, reconnect, port editing with re-indexing, copy/paste with fresh ids, extract to
  subgraph (graph-input/graph-output/output stay in the parent), rename helpers.
- Dangling links left by hand edits become real wires as soon as their node or port appears.
- `coerce*` functions as the JSON boundary for request bodies, clipboard payloads and agent output.
- Validator with deterministic diagnostic ids (25 codes) and a resolver that inlines definitions for the agent.
- About 770 tests, including seeded random-op invariant suites cross-checked against the validator and
  a fuzzed JSON boundary.

**Server core (`src/server`)**
- Paths, atomic file writes, template seeding and `init`, including a git policy for nested repositories:
  no nested `git init`, and a project's own repository when a parent repository ignores it.
- `.gitignore` rules are topped up when the folder already had one; re-running init never commits pending changes.
- Git via `execFile` only. Add/commit/log are scoped to the project folder when it is nested; the
  halugraph identity is used only for the missing half of the user's identity; retries on `index.lock`.
- `ProjectStore`: validated all-or-nothing saves with default commit messages, echo bookkeeping, and the
  server diagnostics `invalid-file-name`, `duplicate-file`, `missing-hlg` and `read-error`.
- File watcher: echo suppression plus an 80 ms re-check; polling on network / VM mounts (WSL2 `/mnt/c`, NFS, SMB).
- Instance detection, the registry, and the 100-byte socket-path rule.
- `CompileManager`: snapshots, a state machine with 409s and idempotent `done`, restart recovery
  ("interrupted"), and a race-free `build/latest` copy.

**Server layer**
- Agent bridge: FIFO queue and waiters, requeue on dead connections, presence, statuses, notifications,
  log, agent diagnostics and dialogs.
- Imperative event instructions.
- Transport security: 415 for non-JSON mutations; 403 for a foreign Origin or Host (DNS-rebinding guard);
  10 MB body limit; `--allow-origin`.
- Every §5.4 route, plus `GET /api/dialogs`.
- Compile routes: a derived `compile` status; cancel withdraws a still-queued compile event; a warning
  when no agent is connected.
- `/preview/<id>/` static serving; the UI with SPA fallback.
- WebSocket hub: state on connect and coalesced broadcasts.
- `startServer`: start lock, port retry, unix socket (0600), and a graceful close in under 3 s.
- CLI: `halugraph [path]`, `init`, `list [--json]` and `stop`; bare `help` / `version`; exit codes
  0/1/3; duplicate-signal handling; browser opening, including WSL.
- `bin/halugraph.js` launcher.
- `scripts/build.mjs`: self-contained server bundle, runs without `node_modules`.
- `scripts/dev.mjs` and `scripts/make-wip.mjs`.

**Python agent client (`templates/project/tools/cmd/halugraph-client`)**
- Stdlib-only python ≥ 3.8 client implementing every command of spec §6.1: root discovery, unix socket
  with TCP fallback, pretty JSON output, `{error, hint}` errors, and exit codes 0/1/2/3 (130 on Ctrl+C).
- `ask` returns `answered`, `cancelled` or `pending`; `ping` reports the transport.
- Trust rules: `util/instance.json` must name this project, and the TCP fallback only connects to this machine.
- Limits: `--timeout` capped at 3600; bodies over 10 MB refused before sending.
- Non-UTF-8 arguments handled; unexpected failures still print JSON.
- Agent reference doc `tools/doc/halugraph-client.md`.
- 217 python tests (`client/tests`), including `test_spec.py`, which enforces the spec §6.1 table.
- Real-server tests: `client/tests/client-server.test.ts` and `client/client.integration.test.ts`.

**Project template (`templates/project`)**
- The compiler agent's manual (`AGENTS.md`): the endless `wait` loop, an event table, the ask/answer
  flow and recovery rules.
- Procedures `process/compile.md`, `review.md` and `node-authoring.md`, with commands verified word for word by a test.
- `.claude/settings.json` with pre-approved permissions, and deny rules for compile snapshots.
- The `hlg-runtime` dataflow runtime and the vite-app template, including a reference compile of
  `examples/hello-button`. It is JavaScript in M1; the switch to TypeScript per spec §8 is under way.
- 75 node types (69 library + 6 special), each with an icon and category colours.
- `main.yml` plus 7 example graphs, all in canonical form; they validate with zero errors and one
  documented warning.
- `templates/seed.test.ts` seeds the template like `init` and checks it against `src/shared` and against
  the tables in `docs/spec.md` itself.

**UI foundation (`src/ui`)**
- VS Code-like workbench: a dockview layout with persistence and reset; a menu bar and a status bar with
  a busy indicator, problem counts, git head and preview link; dark and light themes.
- zustand store:
  - dirty tracking by deep compare, per-graph undo/redo with coalescing;
  - save and compile, WebSocket sync with resync after any gap;
  - conflict handling (Reload / Keep mine; Overwrite / Cancel before save/compile);
  - debounced validation including YAML diagnostics.
- Typed REST and WebSocket clients.
- Command registry with palette, quick open and one global key listener. Shortcuts are input-safe and
  handle keyboard layouts (letters by `event.key`).
- Markdown dialogs for agent questions with Later / Esc, toasts and a notification bell (accessible roles).
- Typed UI event bus, including `addNode` / `focusInspector` for the M2 panels.
- Panels, editors and tutorial are placeholders with fixed export names and `data-tour` roots.

**Tests & tooling**
- vitest projects `node` and `ui`; `npm run typecheck` also checks `templates/tsconfig.json`; `client/`
  is included in the root tsconfig.
- Playwright global setup builds the UI once per run. The `hlg` fixture starts one temp project and server
  per test and never leaks.
- `e2e/smoke.spec.ts` and `e2e/compile-loop.spec.ts`: the compile loop in the browser with a scripted
  fake agent, plus cancel.
- The first wip build: `wip/20260928-221128/`.

**Notable fixes from the adversarial reviews**
- Shared: one-sided or non-canonical links when dangling links came alive; serializers crashing on
  mistyped JSON; extract-to-subgraph reordering fan-in; O(n²) paste (283 ms → 14 ms); `__proto__` names.
- Server core:
  - saves failed during a merge (`commit -- .`);
  - projects inside an ignoring parent repository could never commit;
  - a missing `.gitignore` top-up;
  - re-init swept pending changes into a commit;
  - cancel/done races around `build/latest`;
  - `ENAMETOOLONG` temp names;
  - WSL `/mnt` edits never seen.
- Server layer:
  - the watcher lost an external edit made within 50 ms of a server write;
  - a stopped server lingered for 10 s;
  - Ctrl+C under `npm run dev` force-exited without cleanup;
  - the unix-socket check failed open;
  - `--open` did nothing on WSL without `wslview`;
  - the e2e harness leaked servers;
  - `halugraph help` created a folder called `help`.
- Client:
  - a foreign or committed `instance.json` could route the agent to another (even remote) server;
  - `--compile ""` cleared all problems;
  - crashes on non-UTF-8 arguments, huge timeouts and closed stdio.
- Templates:
  - audio never unlocked on touch devices;
  - page theming set the wrong variable;
  - a fragile `cd` in the build step;
  - no identifier rules for generated code;
  - "exit 2: do not retry" would have ended the agent's loop.
- UI:
  - a malformed `/api/all` hung the loading bar;
  - save/compile silently overwrote docs changed on disk;
  - missed file events before the first WebSocket open;
  - Ctrl+Z on QWERTZ matched Ctrl+Y;
  - focus stolen after quick open;
  - no-op edits created undo steps;
  - several accessibility gaps.

**Known gaps carried into M2+** (the first two were closed in M2)
- Graph editor, inspector and panels, node type editor, tutorial and in-app docs are placeholders.
- Previews are served from the same origin as the API.
- Old compile folders are never pruned.
- Not verified on macOS / Windows (Windows is planned for M4) or with a real Claude Code session end to end.

### M0 — scaffold & contracts
- Toolchain: Node 22, TypeScript 7, Vite 8, React 19, MUI 9, dockview-react 8, @xyflow/react 12, zustand 5, vitest 5, Playwright 1.63.
- Binding spec (`docs/spec.md`), shared types (`src/shared/types.ts`) and API contract (`src/shared/api.ts`).
- Repo docs: README, AGENTS, PROCESS, architecture.
