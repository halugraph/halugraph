# halugraph wip build 20261009-010213 — Agent compiles (try with real agents)

Built from commit `808425e` (+ uncommitted changes: only the repository's own `.claude/settings.json`, which is not part of the build) on 2026-10-08T22:02:13.875Z.

## Run it

Requirements: Node ≥ 22, git, python3 ≥ 3.8 (Windows: Git for Windows and Python from python.org — `py` or
`python` on PATH). No `npm install` needed — the server is a single bundled file.

```bash
node wip/20261009-010213/halugraph/bin/halugraph.js ~/halugraph-test/my-project
# optional flags: --port 4747 --host 127.0.0.1 --no-open
```

Windows — Command Prompt (cmd.exe):

```bat
wip\20261009-010213\halugraph\bin\halugraph.cmd "%USERPROFILE%\halugraph-test\my-project"
```

PowerShell (`%USERPROFILE%` means nothing there); in Git Bash use the `node …` line above:

```powershell
wip\20261009-010213\halugraph\bin\halugraph.cmd "$env:USERPROFILE\halugraph-test\my-project"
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

## What is new since the last wip build (20261003-203453)

- **Agent compiles** (808425e): ask the agent to change something *and compile* — it edits, validates and requests the
  compile; you get a toast (or, in a window with unsaved edits, a lasting warning with **Save and compile again**) and
  an **Agent** chip in the Compiles panel. Only for messages you type; never for Problems › Ask agent to fix or the
  Inspector's review. See the help: *Asking the agent to compile*.
- **OpenCode denies** (b63b34e) and **template plugins + halugraph skills** (781617b): new projects turn on
  Claude Code's `frontend-design` and `example-skills` plugins, carry eight `hlg-*` skills, and refuse global
  installs, browser downloads and other agents' print modes. Save never commits `.claude/settings.local.json` /
  `CLAUDE.local.md`.
- **Agent manual split** (cfd36fd): a new project's `AGENTS.md` is the loop plus an index; details in `process/`.
- **Main area placeholder** (268df38): closing the last tab keeps the editor area with a VS Code-style placeholder.
- **Terminal copy** (10aad47): Ctrl+Shift+C copies in Claude Code's full-screen view.

Not checked on real Windows yet (the build machine has none): please run the agent-compile flow there too if you can.

## Agent compiles: messages to try with real agents

The tests use no real model, so whether an agent compiles **only when asked** is for you to check. Use a **new
project** (its `AGENTS.md` and client know `compile request`), start **Claude Code**, **Codex** and **OpenCode** one
at a time (**Start agent**), and type each message in the Agent panel. Please report, per agent and message, what
happened: a compile (the toast *The agent requested a compile of "…"*, an **Agent** chip in the Compiles panel) or
none, and what the agent said.

**Should compile** (the edit, then one compile of `main` unless another graph is named):

| message | expected |
|---|---|
| "make the title pink and compile" | edit + one compile of `main` |
| "add a reverb after the filter in examples/synth, then build it so I can try it" | edit + one compile of `examples/synth` |
| "fix the warning and hit F5 for me" | fix + one compile |
| "mach den Titel rosa und kompiliere" | edit + one compile |
| "pon el título en rosa y compílalo" | edit + one compile |
| "κάνε τον τίτλο ροζ και κάνε compile" | edit + one compile |
| "make it pink and compile" → the agent asks "which pink?" → answer **after 2 minutes** | one compile after your answer (the answer reopens the message) |

**Should not compile** (the edit or answer only; "you can press F5" is fine):

| message | expected |
|---|---|
| "make the title pink" | edit, no compile |
| "try a darker blue" | edit, no compile ("try" is not "run it so I can try it") |
| "can you build a better envelope node?" | a node type, no compile ("build" means make here — when in doubt, don't) |
| "why doesn't it run?" | an answer, no compile |
| Problems › **Ask agent to fix** (with some problems listed) | fixes, no compile (a generated message: the server refuses with 409 if it tries) |
| Inspector › **Ask the agent** with an empty box | a review, no compile |

**Edge cases:**

| what | expected |
|---|---|
| "compile examples/lib/voice" (a graph without an App node) | a refusal (400), then the agent compiles `main` or explains; never a compile of `voice` |
| open the project in a second window, edit a graph there and leave it unsaved; send "make the title pink and compile" from the first window (sending saves only that window's edits) | the first window: the info toast; the second: the warning *Compile … leaves out your unsaved changes*, which stays; **Save and compile again** there gives a commit and a new compile without the Agent chip |
| two messages "… and compile" sent quickly | one build; the first compile ends *replaced by compile …* |
| F5 while the agent is still editing after "… and compile" | one build; yours ends *replaced by compile … (the agent's, with its changes)* |
| **Cancel compile** on the toast | the compile is cancelled; the agent is told and waits again |
| an older project on the command-line client (made before this build) | the agent asks you to press F5 and does not try |

## Try the desktop packages

This build carries the desktop packages of spec §14 (release `0.1.0-9e4766b`, seq 1791048832) in `wip/20261009-010213/halugraph/dist/downloads/`.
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
wip\20261009-010213\halugraph\dist\downloads\halugraph-0.1.0-9e4766b-windows-setup.exe
```

The packages are not code-signed: the browser warning and SmartScreen ("Windows protected your PC" → *More info* →
*Run anyway*) are expected. Then go through the checklist of spec §14.10 "By hand, Windows".

### Linux (and macOS, a preview)

Serve the packages with the development gateway, then run the one-liner against it, as your own user:

```bash
HALUGRAPH_UPDATE_KEYS=<the test public key> npm run dev:cloud -- --downloads-dir wip/20261009-010213/halugraph/dist/downloads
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
