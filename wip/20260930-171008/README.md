# vibegraph wip build 20260930-171008 — M4 Windows support

Built from commit `e9a4c79` (+ uncommitted changes) on 2026-09-30T14:10:08.733Z.

## Run it

Requirements: Node ≥ 22, git, python3 ≥ 3.8 (Windows: Git for Windows and Python from python.org — `py` or
`python` on PATH). No `npm install` needed — the server is a single bundled file.

```bash
node wip/20260930-171008/vibegraph/bin/vibegraph.js ~/vibegraph-test/my-project
# optional flags: --port 4747 --host 127.0.0.1 --no-open
```

Windows — Command Prompt (cmd.exe):

```bat
wip\20260930-171008\vibegraph\bin\vibegraph.cmd "%USERPROFILE%\vibegraph-test\my-project"
```

PowerShell (`%USERPROFILE%` means nothing there); in Git Bash use the `node …` line above:

```powershell
wip\20260930-171008\vibegraph\bin\vibegraph.cmd "$env:USERPROFILE\vibegraph-test\my-project"
```

Then open the printed URL. To attach the AI compiler, in another terminal (the server prints the exact
line for the shell you started it from — on Windows e.g. `cd /d "<project>" && claude` in cmd.exe or
`Set-Location -LiteralPath '<project>'; claude` in PowerShell):

```bash
cd ~/vibegraph-test/my-project && claude
> Read AGENTS.md and strictly follow it.
```

Stop it with Ctrl+C (Windows: Ctrl+C or Ctrl+Break) or `vibegraph stop <project>`.

## What's in this build

**Milestone M4: Windows support.** vibegraph now runs on Windows 10/11 as well as Linux. That covers the
server, the CLI, the web UI, the agent client, new projects and the compile procedure, with Claude Code
working in Git Bash. Everything was verified on **real Windows** (Node 22, Git for Windows, Python 3.11).

### Works now

- **Start it from any Windows shell:** `bin\vibegraph.cmd <folder>` (cmd or PowerShell), or
  `node bin/vibegraph.js <folder>` (Git Bash). The "Start your agent" line names your shell and gives the
  right command for it.
- **Agent connection:** a named pipe per project. The Python agent client talks TCP on Windows and prints
  UTF-8 whatever the console code page.
- **`tools/cmd/vibegraph-client` works unchanged in Git Bash**, which is what Claude Code uses on Windows.
  It finds a *working* Python (python3, python, `py -3`), skipping the Microsoft Store stub.
  `tools\cmd\vibegraph-client.cmd` covers cmd and PowerShell.
- **Stopping:** Ctrl+C, Ctrl+Break and closing the console window all stop the server cleanly.
  `vibegraph stop` works from any shell.
- **Filesystem:**
  - saves survive antivirus / indexer file locks;
  - path checks ignore letter case;
  - names Windows cannot store (`con`, `aux.v2`, a trailing dot) are refused on every platform, so
    projects stay portable;
  - long paths work;
  - UNC and `\\wsl$` projects are watched by polling.
- **Security:**
  - hidden files can't be read through Windows 8.3 short names (`ENV~1`) or `:stream` names;
  - vibegraph never takes over a port another program already listens on;
  - Hyper-V/WSL-reserved ports are skipped with a clear hint.
- **Projects:** new projects get a `.gitattributes`, so a Windows git keeps LF files and byte-exact attachments.
- **The agent connect card** (Agent panel, Welcome, tutorial) offers **PowerShell / Command Prompt / Git
  Bash** tabs with correctly quoted commands when the server runs on Windows.

### Try this on Windows

1. Copy this build's `vibegraph` folder to Windows, or open it through `\\wsl$`. In **cmd**:
   `bin\vibegraph.cmd "%USERPROFILE%\vibegraph-test\m4"`. In **PowerShell**:
   `bin\vibegraph.cmd "$env:USERPROFILE\vibegraph-test\m4"`.
2. In the project folder, from Git Bash: `tools/cmd/vibegraph-client ping`. From cmd:
   `tools\cmd\vibegraph-client.cmd ping`.
3. Attach Claude Code for Windows (`claude` in that folder; it uses Git Bash), then say "Read AGENTS.md
   and strictly follow it.", and press F5.

On Linux nothing changed for you; the same build runs there as before.

### Known gaps (next: M5 terminal + agent launcher, then M6 MCP)

- Not verified on real Windows:
  - a live Claude Code session (claude.exe is installed, but we don't act on your account);
  - the genuine Microsoft Store stub (this machine has a real Store Python, so the stub is covered by
    fakes);
  - a second Windows user against the pipe;
  - machines with long paths disabled;
  - an interactive mintty Ctrl+C.
- macOS has never been run.
- One client call from Git Bash costs about 0.7 s, mostly process start. Setting `VIBEGRAPH_PYTHON` to your
  python.exe saves about 0.3 s.

### Test status

| | Linux | real Windows |
|---|---|---|
| typecheck | clean | clean |
| vitest | 6814 passed (24 skipped) | 6836 passed (13 skipped) |
| python | 321 OK | 321 OK |
| Playwright | 197 passed | 196 passed, 1 Linux-only skip |

Every skip names its platform reason. Before M4, 82 node tests failed on Windows and the Python suite
could not start there.
