# halugraph wip build 20261001-051724 — M5 integrated terminal + agent launcher

Built from commit `176e5e7` (+ uncommitted changes) on 2026-10-01T02:17:25.014Z.

## Run it

Requirements: Node ≥ 22, git, python3 ≥ 3.8 (Windows: Git for Windows and Python from python.org — `py` or
`python` on PATH). No `npm install` needed — the server is a single bundled file.

```bash
node wip/20261001-051724/halugraph/bin/halugraph.js ~/halugraph-test/my-project
# optional flags: --port 4747 --host 127.0.0.1 --no-open
```

Windows — Command Prompt (cmd.exe):

```bat
wip\20261001-051724\halugraph\bin\halugraph.cmd "%USERPROFILE%\halugraph-test\my-project"
```

PowerShell (`%USERPROFILE%` means nothing there); in Git Bash use the `node …` line above:

```powershell
wip\20261001-051724\halugraph\bin\halugraph.cmd "$env:USERPROFILE\halugraph-test\my-project"
```

Then open the printed URL. To attach the AI compiler, click **Start agent** (Agent panel or status bar):
it opens a terminal tab inside halugraph running Claude Code or Codex (whichever is installed; the
terminal works without extra installs on Windows, macOS and Linux). Or start it yourself in another
terminal (the server prints the exact line for the shell you started it from — on Windows e.g.
`cd /d "<project>" && claude` in cmd.exe or `Set-Location -LiteralPath '<project>'; claude` in PowerShell):

```bash
cd ~/halugraph-test/my-project && claude      # or: codex
> Read AGENTS.md and strictly follow it.
```

Codex asks once whether to trust the project folder: answer yes (its settings in `.codex/` let it reach
halugraph).

Stop it with Ctrl+C (Windows: Ctrl+C or Ctrl+Break) or `halugraph stop <project>`.

## What's in this build

**Milestone M5: integrated terminal and agent launcher.** This is the final M5 build, adversarially reviewed and
verified on Linux and real Windows.

### New in this build

- **Terminal in the web UI.** Press `` Ctrl+` `` to toggle the terminal and `` Ctrl+Shift+` `` for a new one.
  Each tab is a real shell in your project folder:
  - Linux / macOS: your login shell;
  - Windows: Git Bash when installed, else PowerShell.

  Terminals survive a page reload, follow the theme, and have find (Ctrl+Shift+F), clickable links, and
  Restart / Close. Inside a terminal every key goes to the shell: F5 does not compile there, and
  Ctrl+S does not save the project.
- **Start agent.** In the Agent panel, on the Welcome page, in the tutorial's connect step and in the status
  bar, pick **Claude Code**, **Codex** or **Manual instructions**:
  - It shows whether each CLI is installed and its version.
  - It flags an outdated Codex (the 2025 `0.1.x` CLI): "npm i -g @openai/codex@latest".
  - One click opens a terminal tab running `claude "Read AGENTS.md and strictly follow it."`, or the Codex
    equivalent.
  - The first time, answer the CLI's "trust this folder" question in that tab.
- **The Agent panel moved to Ctrl+Shift+Y** (it used to be `` Ctrl+` ``).
- **Codex-ready projects.** New projects get `.codex/rules/halugraph.rules`, which lets Codex run the
  halugraph client through its sandbox, and `.codex/config.toml`. AGENTS.md has a Codex section.
- **Security.** Terminals are on only when halugraph listens on this machine (127.0.0.1). Every terminal
  request needs a secret token that is embedded in the page, and preview pages can never open a terminal.
  Use `--no-terminal` to turn terminals off.
- **Prebuilt PTY binaries.** They ship for Windows, Linux and macOS (x64 and arm64) inside
  `dist/server/node_modules/`, so there is still no npm install and no compiler.

### Try this

1. Start halugraph as before (see "Run it" above). Open a terminal with `` Ctrl+` `` and run
   `tools/cmd/halugraph-client ping` (on Windows in Git Bash; in PowerShell, `tools\cmd\halugraph-client.cmd ping`).
2. Agent panel → **Claude Code** → **Start**. A terminal tab opens with Claude. Answer the trust question once;
   the Agent panel turns "connected" when Claude says hello. Press F5 in the graph.
3. Reload the page. The terminal comes back with its output, and no stray characters are typed into it.

### Known gaps

- On Windows, *typed* emoji arrive as `�` in Git Bash, and sometimes in PowerShell (ConPTY); printed emoji are
  fine. Pastes into Windows shells are slow (~7 KB/s), and Git Bash can lose a Ctrl+C while a program waits
  for input (press it again).
- On a shared computer, other local users could read the terminal token. Terminals are meant for your own
  machine; use `--no-terminal` on shared machines.
- No real Claude or Codex session was launched in tests (fake CLIs are used). Your try is the first real
  run.

### Test status

| | Linux | real Windows |
|---|---|---|
| typecheck | clean | clean |
| vitest | 7641 passed | 7639 passed |
| python | 330 OK | 330 OK |
| Playwright | 230 passed | 229 passed, 1 Linux-only skip |
