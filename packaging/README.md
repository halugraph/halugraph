# packaging/ — the desktop packages' native and shell parts

*(installers; spec §14.)* This folder holds what the desktop packages are made of. `scripts/package.mjs`
(`npm run package`, spec §14.9) puts it into the three payloads, and `scripts/sign-release.mjs` (`npm run
sign-release`) signs the result. The rules and texts all come from `src/shared/desktop.ts`, so nothing here repeats a
text: templates carry `@@NAME@@` placeholders, and the build fills them in (`renderTemplate`, spec §14.9 Templates).

| path | what | made by |
|---|---|---|
| `windows/launcher.c`, `launcher.rc`, `launcher.manifest`, `texts.h`, `hlgcore.h` | `halugraph.exe` (spec §14.3): the GUI launcher, picker, dialogs, PATH editor, `--check-deps`, `--lnk-target`, `--install-json`. `texts.h` is generated from `DESKTOP_TEXT` (`render.mjs --write-texts-h`) and checked in | WP6 |
| `windows/installer.nsi`, `requirements.nsh.in`, `render.mjs` | the NSIS installer and uninstaller. `render.mjs` `renderRequirementsNsh` renders `requirements.nsh` | WP6 |
| `windows/halugraph.cmd` (CRLF), `windows/halugraph` (sh) | `<B>\bin\halugraph.cmd` and `<B>\bin\halugraph` | WP6 |
| `windows/pe.mjs` (+ `pe.d.mts`) | the one PE reader: `readPe`, `manifestOf`, `versionStrings`, `checkLauncher` (the tests' check of the real launcher); `scripts/package.mjs` reads through it too (`inspectPe`, `launcherProblems`) | WP6 |
| `windows/probe.c`, `coretest.c`, `core.test.ts`, `testTools.ts`, `../windows.test.ts` | test-only | WP6 |
| `posix/install.sh`, `posix/halugraph`, `posix/uninstall.sh`, `posix/halugraph.desktop.in` | the one-liner's script, the POSIX launcher, the uninstaller, the Linux app entry (spec §14.4) | WP7 |
| `macos/Info.plist.in`, `macos/app.sh.in` | `~/Applications/halugraph.app` (spec §14.4) | WP7 |
| `posixTestKit.ts`, `posix.test.ts`, `posixHelpers.test.ts`, `posixLauncher.test.ts`, `posixUninstall.test.ts` | test-only (`posixTestKit.ts` `renderInstallShStub` is `scripts/package.mjs`'s `renderInstallSh`) | WP7 |
| `toolchain.json` | the pinned zig (version, tarball, URL, SHA-256) and the lowest makensis | WP6 |
| this README | how the build uses the folder | WP8 |

## How `npm run package` uses this folder

```bash
npm run build
npm run package -- [--dist <dir>] [--out <dir>] [--allow-dirty] [--signing-key <test key>]
                   [--release-name <R>] [--seq <n>] [--only windows,macos,linux]
```

It writes `halugraph-<R>-windows-setup.exe`, `halugraph-<R>-{windows,macos,linux}.tar.gz`, `install.sh` and
`latest.json` into `dist/downloads/` (or `--out`). With `--signing-key` it also writes `latest.json.sig`. The steps:

1. **Inputs.** `dist/` (or `--dist`) must hold `server/cli.mjs`, `ui/index.html` and all six PTY packages
   (`ptyShipProblems` of `scripts/build.mjs`). `build-info.json` must say `dirty: false` unless `--allow-dirty`.
   The release name `<version>-<commit>` (or `--release-name`) must start with `<version>-`.
2. **Tools** (never downloaded): GNU tar ≥ 1.28 and gzip always. For Windows also zig at `toolchain.json`'s
   version (`HALUGRAPH_ZIG`, else `zig` on the PATH; zig of another version is refused) and makensis ≥ `minimum`
   (`HALUGRAPH_MAKENSIS`, else the PATH; `NSISDIR` passes through). A missing tool stops the build before anything
   is written, and the message says where to get it. `--only macos,linux` needs neither.
3. **`halugraph.exe`.** Every file of `windows/` is copied into a temp folder, together with `halugraph.ico` from the
   icon data: `launcher.rc` names the icon without a path, and zig's resource compiler looks in its working folder.
   The copy of `launcher.rc` and `launcher.manifest` beside the icon matters: zig 0.17.0's cache ignores an icon its
   resource compiler found in the working folder when `launcher.rc` itself is elsewhere, so a changed icon would
   not reach the build.
   Then this runs in that folder:
   `zig cc -target x86_64-windows-gnu -Os -s -municode -Wl,--subsystem,windows launcher.c launcher.rc -lole32 -lshell32 -lcomctl32 -luuid -lversion -o halugraph.exe`.
   The build refuses the result (`launcherProblems`, reading through `windows/pe.mjs`) unless it is x86-64 with the
   GUI subsystem and imports only
   Windows system DLLs (`pe.mjs` `isSystemDll`: `KERNEL32`, `COMCTL32`, … and the `api-ms-win-crt-*` UCRT). It must also carry an
   `RT_MANIFEST` that depends on `Microsoft.Windows.Common-Controls` 6.0.0.0, and stay within 128 KiB.
4. **Payloads** (spec §14.1): an allow list (`payloadSources`). It excludes `*.map` and `*.pdb`, and refuses links,
   special files, and paths that are not ASCII or are 200 characters or longer. Files executable in the checkout
   become `0755`, as do `bin/halugraph.js`, `spawn-helper`, the client and the launchers; every other file is
   `0644`. Each payload's `desktop/` gets:

   | payload | `desktop/` | from |
   |---|---|---|
   | Windows | `halugraph.exe`, `halugraph.ico`, `halugraph.cmd`, `halugraph` | step 3; the icon data; `windows/halugraph.cmd` (copied as it stands: no placeholder allowed); `windows/halugraph` (sh) |
   | Linux | `halugraph`, `uninstall.sh`, `halugraph.desktop.in`, `halugraph.svg`, `halugraph-48.png`, `halugraph-128.png`, `halugraph-256.png` | `posix/halugraph`, `posix/uninstall.sh` (sh), `posix/halugraph.desktop.in` (keep); the icon data |
   | macOS | `halugraph`, `uninstall.sh`, `Info.plist.in`, `app.sh.in`, `halugraph.icns` | `posix/halugraph`, `posix/uninstall.sh` (sh), `macos/Info.plist.in` (keep), `macos/app.sh.in` (sh); the icon data |
   | all | `release.json` | `{"release": "<R>", "seq": <n>, "channel": "release" \| "test"}` |

   * **sh:** `@@TEXT_<key>@@` is filled with `shQuote(DESKTOP_TEXT[key])`, unfilled (the scripts fill `<B>`, `<P>` …).
     The install-time placeholders `@@B@@`, `@@H@@`, `@@EXEC@@` and `@@TRYEXEC@@` stay. Anything else stops the
     build, naming the file. The result must pass `sh -n`.
   * **keep:** only the install-time placeholders are allowed.
5. **Archives:** `tar --sort=name --format=pax --mtime=@<commit time> --owner=0 --group=0 --numeric-owner
   --mode=u=rwX,go=rX --pax-option=exthdr.name=%d/PaxHeaders/%f,delete=atime,delete=ctime`, piped through
   `gzip -n -9`. A commit git does not know (a test) takes `seq` as the time. The same dist and `seq` give the same
   bytes.
6. **The installer:** `requirements.nsh` comes from `windows/render.mjs` `renderRequirementsNsh({release, origin})`
   and goes into the temp folder of step 3. Then makensis runs there:
   `makensis -V2 -INPUTCHARSET UTF8 -DHLG_REQUIREMENTS=<requirements.nsh> -DHLG_PAYLOAD=<staged Windows payload> -DHLG_OUTFILE=<setup.exe> installer.nsi`.
   `installer.nsi` includes `${HLG_REQUIREMENTS}` and packs `${HLG_PAYLOAD}\*` (the payload's `desktop\` holds
   `halugraph.exe` and `halugraph.ico`). It must quote every use of a text define (`"${HLG_TEXT_x}"`), because
   `!define` drops the quotes.
7. **`install.sh`** (only when both Linux and macOS are built): `renderInstallSh` (exported) fills every placeholder
   of spec §14.9 Templates. It also offers `@@MACOS_PREVIEW@@` (`'1'` while `MACOS_PREVIEW`, else `''`) and keeps the
   install-time ones. The result must pass `sh -n` and stay within 32 KiB.
8. **The manifest** (spec §14.8): `latest.json` in one line in key order. `parseManifest` checks it. With
   `--signing-key <unencrypted ed25519 PKCS#8 PEM>` (a test key; a key listed in `RELEASE_KEYS` is refused), the
   build also writes `latest.json.sig` and signs the payloads with `channel: "test"`.
9. **Budgets** (`PACKAGE_BUDGETS`). The output folder is replaced as a whole (`<out>.partial`, then renamed), and
   only when it is empty or a set this script wrote, so a failed run leaves the earlier set. Then a log line:
   `package: <R> seq <seq> (makensis <v>, zig <v>) — <sizes>`.

A test key: `openssl genpkey -algorithm ed25519 -out test.key` (or `crypto.generateKeyPairSync('ed25519')`; see
`scripts/packageTestKit.ts` `testKey`). The build prints its public key, which a test-channel copy takes through
`HALUGRAPH_UPDATE_KEYS`.

## Signing (`npm run sign-release`) — the owner, at a terminal

* `--new-key`, once: writes `~/.config/halugraph/release-signing.key`, an encrypted PKCS#8 PEM (aes-256-cbc, `0600`)
  that is never overwritten. It shows the generated passphrase (26 base32 characters) once on the terminal and
  stores it nowhere. It also prints the public key, the key id and the line for `src/shared/releaseKeys.ts`.
* Default (`--dir`, default `dist/downloads/`): checks every file's size and SHA-256 again, then asks for the
  passphrase on `/dev/tty` with echo off. It requires the key id to be in `RELEASE_KEYS`, writes `latest.json.sig`,
  and keeps the manifest as `~/.config/halugraph/manifests/<seq>-<R>.json`.
* `--resign <R> --out <dir>`: a desktop rollback. It takes the kept manifest of `<R>`, gives it a `seq` above every
  kept one and above now, signs it, and writes it into an empty `<dir>`.
* Every mode needs the controlling terminal. Without one (an agent's shell, a service) it refuses with "signing
  needs you at a terminal — agents never sign releases". No flag, file or environment variable carries the
  passphrase.

## Options of the Windows installer for tests (spec §14.3)

`/S` (silent), `/D=<dir>` (refused into a non-empty folder without `install.json`), `/TEST-ROOT=<dir>` (shortcuts,
the uninstall entry, the PATH, RunOnce and `<H>` under `<dir>` and `HKCU\Software\halugraph-test\<leaf>\…`),
`/CHECKS=<file>` (`halugraph.exe --check-deps <file>`, then exit) and `/SOURCE=<url>` (replaces `<P>` in `install.json`).

## Measured sizes

On the build machine on 2026-10-03, by the integration (INT): a real `npm run build` of `0.1.0-9e4766b` with all six
real PTY prebuilds (the win32 ones with their bundled `conpty/`), then `npm run package -- --allow-dirty --signing-key
<test key>` — the full set, makensis 3.10 and zig 0.17.0, 12 s. Two runs with the same `--seq` gave byte-identical
archives, `install.sh`, `latest.json` and (here) even `setup.exe`.

Measured then, against the budgets of then (the Windows ones are 3.9 MB since agent compiles, below):

| file | size | budget (2026-10-03) | used |
|---|---|---|---|
| `halugraph-<R>-windows-setup.exe` | 2,917,088 B (2.92 MB; NSIS LZMA solid) | 3.8 MB | 77 % |
| `halugraph-<R>-windows.tar.gz` | 3,726,994 B (3.73 MB; 10.9 MB unpacked) | 3.8 MB | **98 %** |
| `halugraph-<R>-macos.tar.gz` | 2,206,232 B (2.21 MB) | 2.6 MB | 85 % |
| `halugraph-<R>-linux.tar.gz` | 2,186,889 B (2.19 MB; 7.7 MB unpacked) | 2.6 MB | 84 % |
| `install.sh` | 26,216 B | 32 KiB | 80 % |
| `halugraph.exe` | 113,664 B | 128 KiB | 87 % |

The Windows archive is nearly at its budget (73 KB left). The two bundled `conpty/` folders (x64 and arm64: 2.3 MB
unpacked) take 1.15 MB of it gzipped, and the UI bundle (`dist/ui/assets/index-*.js`, 2.9 MB unpacked, 0.92 MB
gzipped) and `cli.mjs` (2.4 MB) grow with every release. Leaving the bundled ConPTY out (spec §14.12, after a check
on real Windows) frees about 1.15 MB; until then a release whose files grow by about 75 KB gzipped fails the build.

*(agent compiles, 2026-10-08)* It did: the e2e build of the Windows archive (`e2e/install-sh.spec.ts`, a test key) was
3,799,352 B at b63b34e and 3,811,064 B with agent-requested compiles (`cli.mjs` +5 KB, `ui/` +4 KB gzipped), so both
Windows budgets went to 3.9 MB (spec §14.1, `PACKAGE_BUDGETS`) — about 90 KB left (98 % of 3.9 MB).
