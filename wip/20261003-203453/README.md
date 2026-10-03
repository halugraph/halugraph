# halugraph wip build 20261003-203453 — Desktop packages (S6 check)

Built from commit `9e4766b` (+ uncommitted changes) on 2026-10-03T17:34:53.619Z.

## Run it

Requirements: Node ≥ 22, git, python3 ≥ 3.8 (Windows: Git for Windows and Python from python.org — `py` or
`python` on PATH). No `npm install` needed — the server is a single bundled file.

```bash
node wip/20261003-203453/halugraph/bin/halugraph.js ~/halugraph-test/my-project
# optional flags: --port 4747 --host 127.0.0.1 --no-open
```

Windows — Command Prompt (cmd.exe):

```bat
wip\20261003-203453\halugraph\bin\halugraph.cmd "%USERPROFILE%\halugraph-test\my-project"
```

PowerShell (`%USERPROFILE%` means nothing there); in Git Bash use the `node …` line above:

```powershell
wip\20261003-203453\halugraph\bin\halugraph.cmd "$env:USERPROFILE\halugraph-test\my-project"
```

Then open the printed URL. To attach the AI compiler, click **Start agent** (Agent panel or status bar):
it opens a terminal tab inside halugraph running Claude Code, Codex or OpenCode (whichever is installed;
the terminal works without extra installs on Windows, macOS and Linux). OpenCode needs a model: set one up
with `/connect` in OpenCode (or `opencode auth login`); until halugraph sees one it starts OpenCode without
the first prompt and the card says what to type. Or start it yourself in another
terminal (the server prints the exact line for the shell you started it from — on Windows e.g.
`cd /d "<project>" && claude` in cmd.exe or `Set-Location -LiteralPath '<project>'; claude` in PowerShell):

```bash
cd ~/halugraph-test/my-project && claude      # or: codex, opencode
> Read AGENTS.md and strictly follow it.
```

Codex asks once whether to trust the project folder: answer yes (its settings in `.codex/` let it reach
halugraph). OpenCode asks nothing; it reads the project's `opencode.json` (a project made before OpenCode
support gets it with `halugraph init .`).

Stop it with Ctrl+C (Windows: Ctrl+C or Ctrl+Break) or `halugraph stop <project>`.

## What's in this build

Desktop packages (spec §14), integrated, reviewed, fixed and verified, and **not committed**. This build replaces
`wip/20261003-165443` for the manual Windows check (S6). Its packages were made **after** every review fix, so the items
that build could not check (marked *new* below) can be checked on this one.

**The test channel.** Every package in this build is signed with a **test key** made for this build, never the
release key. Test-key packages say `channel: "test"` in `desktop/release.json`. Such a copy also honours a loopback URL
and a key you give it (`HALUGRAPH_UPDATE_URL`, `HALUGRAPH_UPDATE_KEYS`); without them it asks the source it was
installed with: halugraph.com, unless the Windows installer got `/SOURCE=http://127.0.0.1:8765` (see "Try the desktop
packages" below). halugraph.com serves such a copy nothing. The release key list (`src/shared/releaseKeys.ts`) is
still empty, so halugraph.com cannot serve these packages: a production gateway refuses a set it cannot verify.

What changed since `wip/20261003-165443`:

- The fixes of the security and UX reviews are in the packages: dropped folders are classified, plain `halugraph`
  uses halugraph.exe's own picker, `node.cmd` in the current folder is not run, `/D=` is checked, the uninstall
  does not follow junctions, rename retries for Defender, and the RunOnce rules.
- A verifier fix: when a rename into `versions\<R>` keeps failing, the installer now stops with exit code 2. Before,
  it went on as if the rename had worked.
- Test-only changes: new tests close the gaps the mutation checks found. Xvfb displays in the tests no longer leak.
  Three host fixes for git 2.53, the gateway's `close()`, and a Vim test that also runs with `vi`.

Checked on the build machine (Linux, no Windows reachable): typecheck, the vitest suites, the python client tests and
the whole e2e suite. The packages were built with this build's `dist/`. The installer's `CheckBase` (`/D=`) was run
in a test-only NSIS interpreter. **Nothing has run on Windows yet**, so this check is the real test.

## Your manual Windows check (S6)

### A. Added after the reviews (needs this build: the earlier wip's packages did not have these fixes)

1. **Drop and start.** Drop Documents, your user folder and a non-empty folder onto the desktop shortcut. Each one
   must be refused with its message or asked about first. None may start as a project at once.
2. **Plain `halugraph`.** Run `halugraph` without a folder, outside a project, in cmd, Windows PowerShell 5.1 and
   Git Bash. Each must show halugraph.exe's own (modern) folder picker, not the old tree dialog. Plain `halugraph`
   in PowerShell must run the `.cmd`.
3. **`node.cmd` in the current folder.** Put one in an unpacked project folder: `halugraph .` must **not** run it.
   Also try it with Node not on the PATH, and note which message appears: `nodeNeededCli`, or cmd's
   "'node' is not recognized" (`where.exe` still finds `.\node.cmd`; the owner decides).
4. **Planted project.** Plant `C:\Users\Public\.hlg`, then pick `C:\Users\Public\Documents\new` in the picker. It
   must open a new project there, never the planted one.
5. **Uninstall.**
   * `halugraph uninstall --yes` in cmd prints that the removal goes on in the background. Settings → Apps shows
     when it is gone.
   * Edit `install.json` by hand so it is invalid, then uninstall. The last page must show "Left in place" and name
     what it left: the PATH entry, the shortcuts, the Apps & features entry. No `halugraph-cleanup` RunOnce value
     may appear.
   * Make `versions\` a junction to another folder or drive (`mklink /J`), and put a junction inside
     `versions\<R>`. Then uninstall: nothing in either junction's target may be removed.
6. **Install.**
   * A first install with Defender real-time protection on, twice if possible. Neither may fail with
     "cannot write …\versions\<R>".
   * `/D=C:\` (and `/D=%USERPROFILE%`) must be refused with `installBaseRefused`: "… cannot hold halugraph: choose a
     folder of its own".
   * A `%` in `/D=` (`/D=C:\hlg 100%`): uninstall with a file in use, and watch the RunOnce `cmd /c` line.
   * A machine PATH longer than 1024 characters on the installer's needs page, then **Check again**.
7. **Rename failure (new: checks the verifier's fix).** Create a plain **file** at
   `%LOCALAPPDATA%\Programs\halugraph\versions\<R>` (`<R>` = this build's release, see below), then run
   `setup.exe /S` again. After about 30 s it must stop with exit code 2 (`echo %ERRORLEVEL%`), saying
   "cannot write …\versions\<R>". `current` must be unchanged.
8. **New: `foo.bat` in a project's terminal.** Start a server with `halugraph` from cmd. In one of its terminals, in
   the project folder, `foo.bat` will not run; only `.\foo.bat` runs. This is because
   `NoDefaultCurrentDirectoryInExePath=1` is inherited from `halugraph.cmd`. A desktop start does not have this.
   Note what you see; the owner decides.
9. **Update.** The update served by `py -m http.server` (lines in "An update" below) must not crash with an
   `AssertionError`. If it fails, the reason must be one line, and a second `halugraph update` must work.
10. **Optional, WSL.** Run `halugraph` from a subfolder of a project on `/mnt/c`. On such 0777 mounts the upward
    search stops at the 0777 project folder (the S-SEC-1 side effect). Expect `noProjectHere`, and picking the
    subfolder to ask whether to make it a nested project. Note whether that is acceptable.

### B. The rest of spec §14.10 "By hand, Windows"

1. **Download and install.**
   * The browser download, the browser's warning, then SmartScreen ("Windows protected your PC" → *More info* →
     *Run anyway*).
   * The installer's needs page (Node.js 22, Git, Python 3.8, an agent, each linked), and the Finish checkbox.
   * Apps & features shows halugraph with its name, version, size and icon, and uninstalls it from there.
   * A Desktop icon (also on a OneDrive Desktop) and a Start menu entry.
2. **The installer, until the real-Windows suites have run once.**
   * The needs page with Node missing, then **Check again** after installing it.
   * A silent `/S` install and a silent uninstall.
3. **A new terminal** (Command Prompt, PowerShell with plain `halugraph`, Git Bash). The PATH entry works,
   `halugraph --version` runs, and `halugraph check` lists what the computer has.
4. **Double-click the icon.**
   * No console window opens, and the desktop start writes its log (`%USERPROFILE%\.halugraph\desktop\logs\`).
   * The folder picker comes up **in front** of the browser, also for a folder with a Unicode name.
   * Cancel ends quietly. An empty folder opens; a non-empty folder asks first.
   * The browser opens the project. A second double-click on the same project opens its tab.
   * Two projects can run side by side.
5. **In the editor.**
   * A project's terminal works (the inbox ConPTY).
   * Start agent finds Claude Code / Codex / OpenCode.
   * The Welcome page's **Missing on this computer** card appears when something is missing.
   * File → **Stop halugraph…** works.
   * The idle stop happens 30 minutes after the last tab closed. Any open terminal shell, even one idle at its
     prompt, now holds the idle stop.
6. **An update applied at the next start.**
   * Serve the second set with `py -m http.server 8765 --bind 127.0.0.1` on the Windows PC itself. Install with
     `/SOURCE=http://127.0.0.1:8765`, or set `setx HALUGRAPH_UPDATE_URL http://127.0.0.1:8765` before the first
     start. `setx HALUGRAPH_UPDATE_KEYS <test public key>` reaches desktop starts after you sign out and in again.
   * A start checks at most once a day, a failed check included. So delete `update-state.json` before using the
     icon route, or run `halugraph update`.
   * The update replaces `halugraph.exe` and `bin\halugraph.cmd` while they run.
   * The older version is kept as the one `current` replaced; a third release removes it once its server stopped.
   * `halugraph update --off` / `--on` work.
   * Undo the `setx` values afterwards (`reg delete HKCU\Environment /v … /f`).
7. **Uninstall.**
   * With one project running from the install, which is stopped, and one from a checkout, which is kept and named.
   * With a file still in use: the RunOnce clean-up runs at the next sign-in.
   * `halugraph uninstall` inside halugraph's own terminal is refused.
   * A project saved under the install folder is kept. The shortcuts, the PATH entry and
     `%LOCALAPPDATA%\Programs\halugraph` are gone.
   * Installing again over an existing install keeps your update setting.
8. **If you can.**
   * Turn Smart App Control on (on a machine that allows it); the block must match the docs.
   * A user folder with a non-ASCII name (`C:\Users\Zoë`).
   * Windows on ARM.

### C. If a Windows machine becomes reachable from the build machine

Run the real-Windows suites, which skip here with "no Windows machine is reachable" in their titles:

```bash
node scripts/win-test.mjs --key installers-int -- npx vitest run packaging/windows.test.ts src/server/desktop src/server/cli.test.ts
```

## Try the desktop packages

This build carries the desktop packages of spec §14 (release `0.1.0-9e4766b`, seq 1791048832) in `wip/20261003-203453/halugraph/dist/downloads/`.
They are signed with a **test key** (key id `70c394fd67c97f8e`): the payloads say `channel: "test"`, so an installed copy
takes updates only from a loopback URL and a key you give it (`HALUGRAPH_UPDATE_URL`, `HALUGRAPH_UPDATE_KEYS`), never
from halugraph.com. Nothing here is signed with the release key.

| file | size | SHA-256 |
|---|---|---|
| `halugraph-0.1.0-9e4766b-windows-setup.exe` | 2919693 bytes | `3ab485017f34144b12d78f79efe3b0d58ae8c1a3bcfa8c0dd32c8cca3f360041` |
| `halugraph-0.1.0-9e4766b-windows.tar.gz` | 3730332 bytes | `418255fd4f45a7553516e1c411cac92eaaa19629a5ad060ebadf948b0b6d041e` |
| `halugraph-0.1.0-9e4766b-macos.tar.gz` | 2209425 bytes | `3a3a918c780924e69e6c5e54a752f2285817ddacdf5708d602bd0dc4e0e6071a` |
| `halugraph-0.1.0-9e4766b-linux.tar.gz` | 2187048 bytes | `1b3be3fafefe4ffa7d1be3bc08fbc167b51c00d4a1774816b34fea63be714359` |
| `install.sh` | 26477 bytes | `7b2d74188e033ddd8880d19e5384ed515b1e93bf30cffe72d0f715d5611d0257` |

### Windows

Run the installer from the wip folder (Explorer, or a terminal):

```bat
wip\20261003-203453\halugraph\dist\downloads\halugraph-0.1.0-9e4766b-windows-setup.exe
```

The packages are not code-signed: the browser warning and SmartScreen ("Windows protected your PC" → *More info* →
*Run anyway*) are expected. Then go through the checklist of spec §14.10 "By hand, Windows".

To try the update below without halugraph.com, install from a terminal with the update source given: the copy then
never asks halugraph.com (its `install.json` records the loopback source; a test-key copy accepts one):

```bat
wip\20261003-203453\halugraph\dist\downloads\halugraph-0.1.0-9e4766b-windows-setup.exe /SOURCE=http://127.0.0.1:8765
```

### Linux (and macOS, a preview)

Serve the packages with the development gateway, then run the one-liner against it, as your own user:

```bash
HALUGRAPH_UPDATE_KEYS=CAnweNzqnrnkeu9tBamM0vkBimbz7jVyDEoLBOAXOlA= npm run dev:cloud -- --downloads-dir wip/20261003-203453/halugraph/dist/downloads
curl -fsSL http://hlg.localhost:<port>/install.sh | HALUGRAPH_DOWNLOAD_URL=http://hlg.localhost:<port> sh
```

`<port>` is the one `npm run dev:cloud` prints. The development gateway serves a set signed with a test key only when
`HALUGRAPH_UPDATE_KEYS` names that key (else its banner says `not served` and why). `halugraph check` lists what the
computer has; `halugraph uninstall --yes` removes the install again (your projects stay).

### An update (the manual check of spec §14.10)

`halugraph/update-test/` holds a second set (release `0.1.0-s6check2`, seq 1791048833), signed with the same test key and laid out as
the `/_/dl/` files of a download origin. The development gateway answers only its own host name (`hlg.localhost`; any
other Host gets 421), and Windows does not resolve `*.localhost`, so a plain static server on 127.0.0.1 stands in for
it: a loopback URL, as the test channel requires (no SSH tunnel needed). Python is one of the things halugraph needs.

Windows — installed with `/SOURCE=http://127.0.0.1:8765` (above) the copy never asks halugraph.com; without it, its
first start asks halugraph.com. In the copied wip folder; desktop starts get the values through `setx` (Explorer
passes them on after you sign out and in again):

```bat
py -m http.server 8765 --bind 127.0.0.1 --directory "wip\20261003-203453\halugraph\update-test"
setx HALUGRAPH_UPDATE_URL http://127.0.0.1:8765
setx HALUGRAPH_UPDATE_KEYS CAnweNzqnrnkeu9tBamM0vkBimbz7jVyDEoLBOAXOlA=
```

A start checks at most once a day — 24 hours after the last check, a failed one included (the first start after the
install already checked) — so remove the state file first, or run `halugraph update` in a new terminal instead:

```bat
del "%LOCALAPPDATA%\Programs\halugraph\update-state.json"
```

Start halugraph from its icon (or run `halugraph update`): it installs `0.1.0-s6check2` next to the first release, and the
next start of a project runs it (File → Stop halugraph, then open it again).
With two releases the first release's folder stays: it is the one `current` replaced, kept for a server that may still
run it (a third release would remove it). Undo the two values afterwards:

```bat
reg delete HKCU\Environment /v HALUGRAPH_UPDATE_URL /f
reg delete HKCU\Environment /v HALUGRAPH_UPDATE_KEYS /f
```

Linux — a copy installed with the one-liner above:

```bash
python3 -m http.server 8765 --bind 127.0.0.1 --directory wip/20261003-203453/halugraph/update-test &
HALUGRAPH_UPDATE_URL=http://127.0.0.1:8765 HALUGRAPH_UPDATE_KEYS=CAnweNzqnrnkeu9tBamM0vkBimbz7jVyDEoLBOAXOlA= halugraph update
```
