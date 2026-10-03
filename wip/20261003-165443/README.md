# halugraph wip build 20261003-165443 — Desktop packages

Built from commit `9e4766b` (+ uncommitted changes) on 2026-10-03T13:54:44.311Z.

## Run it

Requirements: Node ≥ 22, git, python3 ≥ 3.8 (Windows: Git for Windows and Python from python.org — `py` or
`python` on PATH). No `npm install` needed — the server is a single bundled file.

```bash
node wip/20261003-165443/halugraph/bin/halugraph.js ~/halugraph-test/my-project
# optional flags: --port 4747 --host 127.0.0.1 --no-open
```

Windows — Command Prompt (cmd.exe):

```bat
wip\20261003-165443\halugraph\bin\halugraph.cmd "%USERPROFILE%\halugraph-test\my-project"
```

PowerShell (`%USERPROFILE%` means nothing there); in Git Bash use the `node …` line above:

```powershell
wip\20261003-165443\halugraph\bin\halugraph.cmd "$env:USERPROFILE\halugraph-test\my-project"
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

Desktop packages (spec §14), integrated and **not committed**. halugraph can now be installed without a checkout:
a Windows installer, and a one-line `install.sh` for Linux and macOS (macOS is a **preview**: it has never run on a
Mac). An installed copy has an app icon that opens a folder picker, updates itself, and uninstalls cleanly.

**The test channel.** Every package in this build is signed with a **test key** made for this build, never the
release key (that one is the owner's, at a terminal: `npm run sign-release`). Test-key packages say
`channel: "test"` in `desktop/release.json`. Such a copy also honours a loopback URL and a key you give it
(`HALUGRAPH_UPDATE_URL`, `HALUGRAPH_UPDATE_KEYS`); without them it asks the source it was installed with —
halugraph.com, unless the Windows installer got `/SOURCE=http://127.0.0.1:8765` (see "Try the desktop packages"), and
halugraph.com serves it nothing. The release key list
(`src/shared/releaseKeys.ts`) is still empty, so halugraph.com cannot serve these packages: a production gateway
refuses a set it cannot verify.

What is new for you to try:

- **Windows**: the installer below (per user, no admin rights), the icon → the folder picker, File → **Stop
  halugraph…**, the **Missing on this computer** card on the Welcome page, `halugraph check`, `halugraph update`,
  `halugraph uninstall`.
- **Linux**: the one-liner against `HALUGRAPH_UPDATE_KEYS=<the test public key> npm run dev:cloud -- --downloads-dir …`
  (below: the gateway serves this test-key set only when the key is named); the app menu entry.
- **halugraph.com** (`HALUGRAPH_UPDATE_KEYS=<the test public key> npm run dev:cloud -- --downloads-dir …`): the landing
  page's **Run it on your computer**, `/_/download` with every checksum, and the password sign-in page with the
  downloads card.
- **Terminal habit changes**: `halugraph` without a path starts the project the current folder is in (outside a
  project it opens the picker); `halugraph stop` without a path stops that project.

Checked on the build machine (Linux, no Windows reachable): typecheck; the vitest suites; the python client tests;
the whole e2e suite, including the new `e2e/install-sh.spec.ts` (the real one-liner against the dev gateway, an
update to a second set, a replayed older set refused, uninstall leaving `HOME` as it was, also under busybox sh); the
packages built twice give the same bytes; the update from a plain static server (the lines below) by hand.

**Your manual Windows check (S6)** — nothing has run on Windows yet, so this is the real test. Please cover:

1. *Download and install*: the browser's download warning, SmartScreen (*More info* → *Run anyway*), the installer's
   needs page (Node.js 22, Git, Python 3.8, an agent — each linked), the Finish checkbox. Apps & features shows
   halugraph with name, version, size and icon. A Desktop icon (also on a OneDrive Desktop) and a Start menu entry.
2. *A new terminal* (cmd, Windows PowerShell 5.1, Git Bash): `halugraph --version`, `halugraph check`.
3. *Double-click the icon*: no console window flashes; the folder picker comes **in front** of the browser; Cancel
   ends quietly; an empty folder opens; a non-empty folder asks first; your user folder and Documents are refused
   with a message; the browser opens the project; a second double-click on the same project opens its tab; two
   projects side by side; the log is in `%USERPROFILE%\.halugraph\desktop\logs\`.
4. *In the editor*: a terminal tab works (the inbox ConPTY); Start agent finds Claude Code / Codex / OpenCode; the
   Welcome page's card when something is missing (e.g. no Python on the PATH); File → Stop halugraph… and the
   stopped status line; the idle stop 30 minutes after the last tab closed.
5. *An update* (lines in "An update" below — install with `/SOURCE=http://127.0.0.1:8765`, or set the two `setx`
   values before the first start; a start checks at most once a day, a failed check included, so delete
   `update-state.json` before the icon route, or use `halugraph update`): the second release installs next to the
   first, the next start of a project runs it, Apps & features shows the new version; the first release's folder
   stays (it is the one `current` replaced; a third release removes it); `halugraph update --off` / `--on`. Undo the
   two `setx` values afterwards.
6. *Uninstall* from Apps & features with one project running from the install (it is stopped) and one from a
   checkout (left running and named); a project saved under the install folder is kept; the shortcuts, the PATH
   entry and `%LOCALAPPDATA%\Programs\halugraph` are gone. `halugraph uninstall` inside halugraph's own terminal is
   refused. Install again over an existing install keeps your update setting.
7. *If you can*: Smart App Control on (the block should match the docs), a user folder with a non-ASCII name
   (`C:\Users\Zoë`), Windows on ARM.
8. *Added after the security and UX reviews* (the fixes are **not** in this build's packages — they were built
   before; a new wip build carries them — so check these on the next one):
   * Drop a folder (Documents, your user folder, a non-empty folder) onto the desktop shortcut: refused with its
     message or asked first, never a project at once.
   * `halugraph` without a folder in cmd, Windows PowerShell 5.1 and Git Bash, outside a project: the modern folder
     dialog (halugraph.exe's), not the old tree dialog; and plain `halugraph` in PowerShell runs the `.cmd`.
   * A `node.cmd` in the current folder (an unpacked project, say) is **not** run by `halugraph .`.
   * `halugraph uninstall --yes` in cmd prints that the removal goes on in the background; Settings → Apps shows when
     it is gone.
   * A first install with Defender real-time protection on (twice, ideally): no "cannot write …\versions\<R>".
   * `/D=C:\` (or `%USERPROFILE%`): refused with "… cannot hold halugraph: choose a folder of its own".
   * Uninstall after `install.json` was edited by hand to be invalid: the last page names what it left (PATH entry,
     shortcuts, Apps & features entry), and no `halugraph-cleanup` RunOnce value appears.
   * `<B>\versions` made a junction to another drive (`mklink /J`), then uninstall: nothing in the junction's target is
     removed; a junction inside `versions\<R>` is not followed.
   * `C:\Users\Public\.hlg` planted, then pick `C:\Users\Public\Documents\new` in the picker: a new project there,
     never the planted one.
   * A `%` in the install folder (`/D=C:\hlg 100%`): the RunOnce `cmd /c` line of an uninstall with a file in use.
   * The update from `py -m http.server` (below) never crashes with an `AssertionError`; if it fails, the reason is a
     line, and a second `halugraph update` works.
   * A machine PATH longer than 1024 characters during the installer's needs page and **Check again**.
9. *If a Windows machine becomes reachable from the build machine*: the skipped real-Windows suites,
   `node scripts/win-test.mjs --key installers-int -- npx vitest run packaging/windows.test.ts src/server/desktop src/server/cli.test.ts`
   (they skip here with "no Windows machine is reachable" in their titles).

## Try the desktop packages

This build carries the desktop packages of spec §14 (release `0.1.0-9e4766b`, seq 1791035610) in `wip/20261003-165443/halugraph/dist/downloads/`.
They are signed with a **test key** (key id `6a0ce2f2b3fb5579`): the payloads say `channel: "test"`, so an installed copy
takes updates only from a loopback URL and a key you give it (`HALUGRAPH_UPDATE_URL`, `HALUGRAPH_UPDATE_KEYS`), never
from halugraph.com. Nothing here is signed with the release key.

| file | size | SHA-256 |
|---|---|---|
| `halugraph-0.1.0-9e4766b-windows-setup.exe` | 2917475 bytes | `5179e90def76423d2964cc45685d741428ff33e6000cd305273c96770c3bab05` |
| `halugraph-0.1.0-9e4766b-windows.tar.gz` | 3726994 bytes | `2c74ff85ac510728a0341eed54123291bc072de3ab445aa09c541daf924f6537` |
| `halugraph-0.1.0-9e4766b-macos.tar.gz` | 2206232 bytes | `35617fdd00be75a714eb6e0559dc3476736992dc8e3d36944ab2f67ca979dcc2` |
| `halugraph-0.1.0-9e4766b-linux.tar.gz` | 2186890 bytes | `aa11152d6964fcca60ce5e1f81c1d8b2f6aa1818f3df66910806be4cb814a320` |
| `install.sh` | 26216 bytes | `a382ac59921e5f39161671aff240517003047320df724900e4494a2f731b3b3d` |

### Windows

Run the installer from the wip folder (Explorer, or a terminal):

```bat
wip\20261003-165443\halugraph\dist\downloads\halugraph-0.1.0-9e4766b-windows-setup.exe
```

The packages are not code-signed: the browser warning and SmartScreen ("Windows protected your PC" → *More info* →
*Run anyway*) are expected. Then go through the checklist of spec §14.10 "By hand, Windows".

To try the update below without halugraph.com, install from a terminal with the update source given: the copy then
never asks halugraph.com (its `install.json` records the loopback source; a test-key copy accepts one):

```bat
wip\20261003-165443\halugraph\dist\downloads\halugraph-0.1.0-9e4766b-windows-setup.exe /SOURCE=http://127.0.0.1:8765
```

### Linux (and macOS, a preview)

Serve the packages with the development gateway, then run the one-liner against it, as your own user:

```bash
HALUGRAPH_UPDATE_KEYS=IKMDz0rphmJxh/JCffWHzsY80ftNowfk9H6aNbrVNxI= npm run dev:cloud -- --downloads-dir wip/20261003-165443/halugraph/dist/downloads
curl -fsSL http://hlg.localhost:<port>/install.sh | HALUGRAPH_DOWNLOAD_URL=http://hlg.localhost:<port> sh
```

`<port>` is the one `npm run dev:cloud` prints. The development gateway serves a set signed with a test key only when
`HALUGRAPH_UPDATE_KEYS` names that key (else its banner says `not served` and why). `halugraph check` lists what the
computer has; `halugraph uninstall --yes` removes the install again (your projects stay).

### An update (the manual check of spec §14.10)

`halugraph/update-test/` holds a second set (release `0.1.0-wip2`, seq 1791035611), signed with the same test key and laid out as
the `/_/dl/` files of a download origin. The development gateway answers only its own host name (`hlg.localhost`; any
other Host gets 421), and Windows does not resolve `*.localhost`, so a plain static server on 127.0.0.1 stands in for
it: a loopback URL, as the test channel requires (no SSH tunnel needed). Python is one of the things halugraph needs.

Windows — installed with `/SOURCE=http://127.0.0.1:8765` (above) the copy never asks halugraph.com; without it, its
first start asks halugraph.com. In the copied wip folder; desktop starts get the values through `setx` (Explorer
passes them on after you sign out and in again):

```bat
py -m http.server 8765 --bind 127.0.0.1 --directory "wip\20261003-165443\halugraph\update-test"
setx HALUGRAPH_UPDATE_URL http://127.0.0.1:8765
setx HALUGRAPH_UPDATE_KEYS IKMDz0rphmJxh/JCffWHzsY80ftNowfk9H6aNbrVNxI=
```

A start checks at most once a day — 24 hours after the last check, a failed one included (the first start after the
install already checked) — so remove the state file first, or run `halugraph update` in a new terminal instead:

```bat
del "%LOCALAPPDATA%\Programs\halugraph\update-state.json"
```

Start halugraph from its icon (or run `halugraph update`): it installs `0.1.0-wip2` next to the first release, and the
next start of a project runs it (File → Stop halugraph, then open it again).
With two releases the first release's folder stays: it is the one `current` replaced, kept for a server that may still
run it (a third release would remove it). Undo the two values afterwards:

```bat
reg delete HKCU\Environment /v HALUGRAPH_UPDATE_URL /f
reg delete HKCU\Environment /v HALUGRAPH_UPDATE_KEYS /f
```

Linux — a copy installed with the one-liner above:

```bash
python3 -m http.server 8765 --bind 127.0.0.1 --directory wip/20261003-165443/halugraph/update-test &
HALUGRAPH_UPDATE_URL=http://127.0.0.1:8765 HALUGRAPH_UPDATE_KEYS=IKMDz0rphmJxh/JCffWHzsY80ftNowfk9H6aNbrVNxI= halugraph update
```
