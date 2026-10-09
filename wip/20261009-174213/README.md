# halugraph wip build 20261009-174213 — Featured works on halugraph.cc

Built from commit `04c25b4` (+ uncommitted changes) on 2026-10-09T14:42:14.050Z.

## Run it

Requirements: Node ≥ 22, git, python3 ≥ 3.8 (Windows: Git for Windows and Python from python.org — `py` or
`python` on PATH). No `npm install` needed — the server is a single bundled file.

```bash
node wip/20261009-174213/halugraph/bin/halugraph.js ~/halugraph-test/my-project
# optional flags: --port 4747 --host 127.0.0.1 --no-open
```

Windows — Command Prompt (cmd.exe):

```bat
wip\20261009-174213\halugraph\bin\halugraph.cmd "%USERPROFILE%\halugraph-test\my-project"
```

PowerShell (`%USERPROFILE%` means nothing there); in Git Bash use the `node …` line above:

```powershell
wip\20261009-174213\halugraph\bin\halugraph.cmd "$env:USERPROFILE\halugraph-test\my-project"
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

## What is new since the last wip build (20261009-010213)

- **Featured works on halugraph.cc** (04c25b4): administrators pin published works to the publish domain's apex
  (`https://halugraph.cc/`). The first pin fills the screen and starts by itself; the others are cards a visitor starts
  one at a time (only one runs at a time); ⓘ and ⛶ on every item. Artists get an **Artist profile** card (artist name,
  homepage, **Don't feature my works**); admins get the **Featured works** card on the admin page (Approve, Move,
  Make hero, Unpin + Undo) and a **Pin** on every Published sites row. A republished work is hidden until an admin
  approves the new build. Unpublish / block / opt-out unpin automatically. Spec §13.16, docs/user *cloud*.
- **halugraph.com terminals start bash** (8d90ad5) and **Claude Code's plugins in the workspace image** (1a716fd) —
  both only visible on a real halugraph.com deployment.

The desktop app (`bin/halugraph.js` below) is unchanged by these: everything new is cloud mode.

## Try Featured works (Linux, from the repository checkout)

```bash
npm run dev:cloud            # prints http://hlg.localhost:<port>/ and the Featured: line
```

1. Sign in as **bob** (fake GitHub), make a project — New project → Start from → **haluworld** —, compile it, and
   **Publish** it from the project page (File → Publish…).
2. On bob's dashboard, the **Artist profile** card: give an artist name and a homepage (`https://…`).
3. Sign out, sign in as **alice** (admin) → **Admin** (`/_/admin/`) → **Published sites**: **Pin** bob's work, or use
   the **Featured works** card's search.
4. Open `http://hlgpub.localhost:<port>/` — the Featured page. Pin a second and third work (alice's too) to see the
   cards, try ⓘ, ⛶, **More works**, and the OS's reduced-motion setting (the hero then waits for a click).
5. As bob, publish the work again: it disappears from the apex, the admin card says *waiting for approval*, and
   **Approve** brings the new build back. Turn on **Don't feature my works**: every pin of bob's goes.

Without any shown pin the apex redirects to the dashboard host, as before.

## Try the desktop packages

This build carries the desktop packages of spec §14 (release `0.1.0-9e4766b`, seq 1791048832) in `wip/20261009-174213/halugraph/dist/downloads/`.
They are signed with a **test key** (key id `70c394fd67c97f8e`): the payloads say `channel: "test"`, so an installed copy
takes updates only from a loopback URL and a key you give it (`HALUGRAPH_UPDATE_URL`, `HALUGRAPH_UPDATE_KEYS`), never
from halugraph.com. Nothing here is signed with the release key.

The test public key: run `npm run wip` with `--test-key <file>` to have it here (`npm run package` printed it too).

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
wip\20261009-174213\halugraph\dist\downloads\halugraph-0.1.0-9e4766b-windows-setup.exe
```

The packages are not code-signed: the browser warning and SmartScreen ("Windows protected your PC" → *More info* →
*Run anyway*) are expected. Then go through the checklist of spec §14.10 "By hand, Windows".

### Linux (and macOS, a preview)

Serve the packages with the development gateway, then run the one-liner against it, as your own user:

```bash
HALUGRAPH_UPDATE_KEYS=<the test public key> npm run dev:cloud -- --downloads-dir wip/20261009-174213/halugraph/dist/downloads
curl -fsSL http://hlg.localhost:<port>/install.sh | HALUGRAPH_DOWNLOAD_URL=http://hlg.localhost:<port> sh
```

`<port>` is the one `npm run dev:cloud` prints. The development gateway serves a set signed with a test key only when
`HALUGRAPH_UPDATE_KEYS` names that key (else its banner says `not served` and why). `halugraph check` lists what the
computer has; `halugraph uninstall --yes` removes the install again (your projects stay).

### An update (the manual check of spec §14.10)

Make a second set with a higher seq, signed with the same test key. On Linux, serve it with the development gateway:

```bash
npm run package -- --allow-dirty --out /tmp/hlg-second --release-name 0.1.0-wip2 --seq 1791048833 --signing-key <the test key file>
HALUGRAPH_UPDATE_KEYS=<the test public key> npm run dev:cloud -- --downloads-dir /tmp/hlg-second
HALUGRAPH_UPDATE_URL=http://hlg.localhost:<port> HALUGRAPH_UPDATE_KEYS=<the test public key> halugraph update
```

For Windows, make the wip build again with that set (`npm run wip -- … --test-key <the test key file> --update-set
/tmp/hlg-second`): it lays the set out as the files a plain static server serves on 127.0.0.1, and this section then
gives the lines (the gateway answers only its own host name, which Windows does not resolve for `*.localhost`).
