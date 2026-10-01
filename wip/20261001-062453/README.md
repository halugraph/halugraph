# halugraph wip build 20261001-062453 — halugraph (M5 + rename)

Built from commit `d40f3a4` on 2026-10-01T03:24:53.996Z.

## Run it

Requirements: Node ≥ 22, git, python3 ≥ 3.8 (Windows: Git for Windows and Python from python.org — `py` or
`python` on PATH). No `npm install` needed — the server is a single bundled file.

```bash
node wip/20261001-062453/halugraph/bin/halugraph.js ~/halugraph-test/my-project
# optional flags: --port 4747 --host 127.0.0.1 --no-open
```

Windows — Command Prompt (cmd.exe):

```bat
wip\20261001-062453\halugraph\bin\halugraph.cmd "%USERPROFILE%\halugraph-test\my-project"
```

PowerShell (`%USERPROFILE%` means nothing there); in Git Bash use the `node …` line above:

```powershell
wip\20261001-062453\halugraph\bin\halugraph.cmd "$env:USERPROFILE\halugraph-test\my-project"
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

**halugraph.** The project has its new name. Feature-wise this is milestone M5: the integrated terminal and
the agent launcher, on top of node attachments (M3) and Windows support (M4).

### What changed with the name

- Start it with `bin/halugraph.js`; on Windows use `bin\halugraph.cmd`.
- The agent client is `tools/cmd/halugraph-client`; on Windows use `tools\cmd\halugraph-client.cmd`.
- A project is marked by its `.hlg` file. Settings live in `~/.halugraph` and in `HALUGRAPH_*` environment
  variables.
- Projects created before the rename are not recognized. Create a new project and copy your `graphs/` and
  `assets/` folders into it.

### Try this

1. `node wip/20261001-062453/halugraph/bin/halugraph.js ~/halugraph-test/first`, then open the printed URL.
2. Press `` Ctrl+` `` for a terminal, and run `tools/cmd/halugraph-client ping` in it.
3. In the Agent panel (Ctrl+Shift+Y), choose **Claude Code**, then **Start**. Press F5 once it is connected.

### Test status

| | Linux | real Windows |
|---|---|---|
| typecheck | clean | clean |
| vitest | 7641 passed | 7639 passed |
| python | 330 OK | 330 OK |
| Playwright | 230 passed | 229 passed, 1 Linux-only skip |
