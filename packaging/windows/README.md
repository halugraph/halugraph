# packaging/windows — `halugraph.exe` and the Windows installer *(installers)*

Spec §14.3 (Windows) and §14.9 (the build). The folder overview and how `npm run package` uses these files are in
[`../README.md`](../README.md). The words all come from `DESKTOP_TEXT` (`src/shared/desktop.ts`): nothing here
types a text.

| file | what |
|---|---|
| `launcher.c` | `halugraph.exe`, GUI subsystem: the desktop start and the helper modes below. One translation unit (the build command names `launcher.c` and `launcher.rc` only) |
| `hlgcore.h` | its portable part, no Windows header: install.json for NSIS (`hlg_install_json_set` / `_get`: unknown keys and values byte for byte, Node's format), PATH entries (`hlg_path_add` / `_remove`), command-line quoting (`hlg_quote_arg`), versions, release names |
| `texts.h` | generated from `DESKTOP_TEXT` by `render.mjs` (`nodeMissingTitle`, `nodeMissingText`, `nodeTooOldText`, `nodeLink`, `installDamaged`, the Node.js link, the origin, the minimum major) — checked in, kept equal by the tests. Regenerate: `node packaging/windows/render.mjs --write-texts-h` |
| `launcher.rc`, `launcher.manifest` | the icon (`halugraph.ico`), the version info, the manifest: `asInvoker`, `Microsoft.Windows.Common-Controls` 6.0.0.0 (TaskDialogIndirect is imported statically), PerMonitorV2, long paths. The manifest stays plain ASCII XML without a comment |
| `installer.nsi` | the NSIS installer and uninstaller |
| `requirements.nsh.in`, `render.mjs` (+ `render.d.mts`) | `renderRequirementsNsh({release, origin})`: the installer's `!define`s (the release, `<P>`, the minimum, the texts it shows, the rows' labels, each dependency's name and Windows link), every value an `nsisString`, unfilled — the installer fills `<B>`, `<path>`, `<name>` at run time |
| `halugraph.cmd` | `<B>\bin\halugraph.cmd`: the spec's block line for line, CRLF, ASCII (`cmdEchoText`) |
| `halugraph` | `<B>\bin\halugraph` for Git Bash: the same rules in sh (LF); `uninstall.exe /S` with Git Bash's argument conversion off |
| `pe.mjs` (+ `pe.d.mts`) | a small PE reader: `readPe`, `manifestOf`, `versionStrings`, and `checkLauncher(bytes, {budget})` — the static checks of spec §14.9 step 5; the one PE reader (`scripts/package.mjs` `inspectPe` / `launcherProblems` read through it) |
| `probe.c` | test-only (real Windows): the top-level windows of one process tree; presses a dialog's button found by a run-keyed title |
| `coretest.c`, `core.test.ts` | test-only: `hlgcore.h` compiled natively with zig (`-fsanitize=undefined`) against JSON.parse / JSON.stringify, a TypeScript model and the MSVC argument rules, with seeded random inputs |
| `testTools.ts` | test-only: finding zig / makensis like the build, the build command, a tiny icon |
| `nsisSubset.ts`, `nsisSubset.test.ts` | test-only: a small interpreter of the NSIS subset `installer.nsi`'s `CheckBase` uses (StrCpy as exec.c, myatoi, LogicLib, WordFind `#` / WordReplace `+`, FindFirst, MessageBox, Quit; anything else throws, naming the line), so `../windows.test.ts` runs the real function on a fake disk — `/D=` a drive root, `%USERPROFILE%` or a folder inside `<H>` → `installBaseRefused` (C-F8) — without Windows |
| `../windows.test.ts` | the static checks of the built files, the installer compile, the .cmd and the Git Bash launcher, and the real-Windows suite |

## Building `halugraph.exe`

```sh
# in a temp folder holding halugraph.ico (WP1's icon data) and copies of launcher.rc and launcher.manifest:
zig cc -target x86_64-windows-gnu -Os -s -municode -Wl,--subsystem,windows \
  packaging/windows/launcher.c launcher.rc -lole32 -lshell32 -lcomctl32 -luuid -lversion -o halugraph.exe
```

* **The .rc beside the icon, always.** zig 0.17.0's cache does not track an icon its resource compiler found in the
  working folder: a build in a new folder with another icon got the **old** icon from the cache **[M]**. An icon
  beside the compiled `.rc` is tracked (a changed icon at the same path is picked up **[M]**). zig's resource compiler
  takes no `-I`.
* zig refuses `-Wl,--no-insert-timestamp`; without it two builds are byte for byte the same **[M]** (a test).
* Size with zig 0.17.0: **about 104 KiB** of the 128 KiB budget (the mingw CRT is about 40 KB of it). Imports:
  `KERNEL32`, `USER32`, `ADVAPI32`, `SHELL32`, `ole32`, `COMCTL32`, `VERSION` and the Universal CRT's
  `api-ms-win-crt-*` (part of Windows 10 and later). Entry `wWinMain` (the CRT's wide GUI start-up).

## The modes (spec §14.3; the last two rows are additions the installer needs)

| invocation | exit |
|---|---|
| `halugraph.exe [args…]` — find Node (the process PATH, then the registry PATH re-read, then `%ProgramFiles%\nodejs`; relative PATH entries are skipped), its version (`ProductName` `Node.js` → `ProductVersion`, else `node -p process.versions.node`, 10 s), `current` (else the newest complete version, logged), then `node <B>\versions\<R>\bin\halugraph.js --desktop args…` with `CREATE_NO_WINDOW`, stdin NUL, stdout + stderr appended to `<H>\desktop\logs\desktop-<yyyymmdd>.log`, from `%USERPROFILE%`, `HALUGRAPH_LAUNCHER` set; no wait | 0, 1 Node missing / too old (a message with `Open nodejs.org`), 2 damaged (`installDamaged`, `<P>` = install.json's `source`) |
| `--pick-folder --title <t> --start <dir>` | 0 + the folder (UTF-8, LF), 1 cancelled, 2 failed |
| `--confirm --title <t> --text <s> --yes <l> --no <l>` | 0 yes, 1 no / closed |
| `--message --title <t> --text <s> [--link <label>]` | 0 OK / closed, 3 the link button |
| `--path add\|remove <dir> [--key <HKCU subkey>]` — `--key` takes `HKCU\…` or the bare subkey; `WM_SETTINGCHANGE` only for `Environment`; a `--key` without a value is refused (never the real PATH by accident) | 0, 2 |
| `--check-deps <file>` — `node ok 22.20.0` / `node old 20.11.1` / `node missing`, `git ok 2.44.0`, `python ok 3.12.3` (`py -3`, `python`, `python3`), `agent ok claude, codex` / `agent missing`; LF lines; `.cmd` / `.bat` through `%SystemRoot%\System32\cmd.exe /d /s /c`; each probe in a job, killed at 10 s | 0, 2 |
| `--lnk-target <file.lnk> [--out <file>]` — **`--out` added**: the target as UTF-16LE for NSIS's `FileReadUTF16LE` (nsExec would read the output in a code page) | 0, 1 |
| `--install-json <file> set <key> <value> …` / `get <key> <out>` — `get` also refuses (2) `null` and a value holding a control character (NSIS would read a shorter path) | 0, 1 (`get`: no key or no file), 2 |
| **`--run-node --limit <ms> --out <file> [--] <args…>`** (added): Node found as a start finds it, run hidden with the arguments, its output as UTF-16LE into `<file>` — the uninstaller's `stop --all --app-under <B>` | node's code, 124 at the limit, 125 no Node, 2 usage |

Test-only environment: `HALUGRAPH_TEST_PATH_KEY=<HKCU subkey>` — its `MachinePath` and `Path` values stand for the
registry PATH (both the start and `--check-deps`), so a test never depends on the machine's PATH.

## The installer

```sh
makensis -V2 -INPUTCHARSET UTF8 -DHLG_REQUIREMENTS=<requirements.nsh> -DHLG_PAYLOAD=<the staged Windows payload> \
  -DHLG_OUTFILE=<halugraph-<R>-windows-setup.exe> packaging/windows/installer.nsi
```

* Pages: Welcome (`installWelcome`, with the update disclosure), What halugraph needs (`--check-deps`, the rows with
  `found <v>` / `too old (<v>)` / `missing` and the `Get …` links, `Check again`, `installNeedsNote`, the desktop-icon
  checkbox), Install, Finish (`installOpenNow`, on only when Node.js was found; `installPathNote`).
* Install: `<B>` refused (exit 2, nothing written) when not empty without `install.json` (`installForeign`), a drive
  root, `%USERPROFILE%` or inside `<H>` (`installBaseRefused`); the payload into `versions\.<R>.partial\`, then
  renamed (not again when `versions\<R>\bin\halugraph.js` exists); stable files deleted or, when in use, renamed to
  `<name>.old-<n>`, then copied; `current`; both renames tried again every 250 ms for up to 30 s
  (`RenameRetrying`: a scanner holds new files a moment), a failure stops the install (exit 2); `install.json` through `--install-json … set` (autoUpdate only on a first
  install; the keys always recorded as `HKCU\…`); the shortcuts (working folder `%USERPROFILE%`); `--path add`; the
  uninstall entry.
* Uninstall: refused inside halugraph's terminal (`TERM_PROGRAM`); `home` and the three keys through `--install-json
  … get` (a missing key = its default; halugraph.exe not answering, install.json unusable or a key that is not
  `HKCU\<subkey>` → no registry change, no RunOnce value, only `<B>`'s files, and the last page says `Left in place …`
  with the PATH entry, the shortcuts and the Apps & features entry); `--run-node … stop --all --app-under <B>` (15 s,
  `HALUGRAPH_HOME` = `home`; its `halugraph: left running …` lines on the last page); `--path remove`; each shortcut
  only when `--lnk-target` names `<B>\halugraph.exe`; the uninstall key only when its `DisplayName` is `halugraph` and
  its `InstallLocation` is `<B>`; the allow list (`versions\<R>` holding `bin\halugraph.js` and
  `dist\server\cli.mjs`, and `.<R>.partial`, without a `.hlg` below them — `RMDir /r`; one with a project kept and
  named, another release-like folder kept and named, a junction never followed, nothing at all when `versions\` is
  itself a junction or symlink; `.<R>.download`; the stable files; `*.old-<n>`, `.*.partial`, `*.download` in
  `<B>` and `<B>\bin`); `RMDir` (never `/r`) of `versions` (not when it is a link), `bin`, `<B>`; `<H>\desktop\logs\desktop-*.log` and
  `recent.json`. What stays in use goes into `%TEMP%\halugraph-cleanup-<n>.cmd` (ASCII: names relative to `<B>`,
  which the RunOnce value passes as `%1`; a version folder is re-checked for `.hlg` before `rmdir /s`) and the
  RunOnce value `"<the Windows folder>\System32\cmd.exe" /d /c ""<file>" "<B>""` (written expanded; the spec writes `%SystemRoot%`) when it is under 260 characters and halugraph.exe answered (else the last page names the script).
* Options: `/S`, `/D=<dir>` (last, unquoted), `/TEST-ROOT="<dir>"`, `/CHECKS="<file>"`, `/SOURCE=<url>` — NSIS's
  `GetOptions` reads a quoted value after the `=`, not a quoted option (`"/TEST-ROOT=C:\a b"` is not seen). The
  uninstaller takes `/TEST-ROOT="<dir>"` again for the two shortcut folders (install.json records the keys and `<H>`,
  not the shortcuts); `_?=<B>` runs it in place (tests).
* The stub is NSIS's x86-unicode one (WOW64 on x64, emulated on arm64). makensis warns (9000) about a name ending in
  `setup.exe` (Windows' compatibility shims); the name is the spec's.
* Test-only define: `HLG_NO_COMPRESS` (stored, so the tests can read the strings).

## Tests

```sh
npx vitest run packaging/windows.test.ts packaging/windows/core.test.ts     # Linux: needs zig 0.17.0 and makensis, else skips naming them
npx vitest run packaging/windows/nsisSubset.test.ts && npx vitest run packaging/windows.test.ts -t CheckBase   # CheckBase, simulated (no tools needed)
node scripts/win-test.mjs --key installers-wp6 -- npx vitest run packaging/windows.test.ts   # real Windows (zig + makensis there)
```

The real-Windows block (every mode, the dialogs pressed by `probe.exe` scoped to the started process tree, a desktop
start with no window, the silent install / uninstall into a test root, `/D=` refused, `/CHECKS`) has **never run**:
this build machine has no Windows (spec §14.10). Its real keys (`HKCU\Environment` `Path`, the uninstall key, RunOnce)
and `%USERPROFILE%\.halugraph` are compared before and after.
