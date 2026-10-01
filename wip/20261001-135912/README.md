# halugraph wip build 20261001-135912 — M6 preview: MCP transport

Built from commit `220b59b` (+ uncommitted changes) on 2026-10-01T10:59:13.301Z.

## Run it

Requirements: Node ≥ 22, git, python3 ≥ 3.8 (Windows: Git for Windows and Python from python.org — `py` or
`python` on PATH). No `npm install` needed — the server is a single bundled file.

```bash
node wip/20261001-135912/halugraph/bin/halugraph.js ~/halugraph-test/my-project
# optional flags: --port 4747 --host 127.0.0.1 --no-open
```

Windows — Command Prompt (cmd.exe):

```bat
wip\20261001-135912\halugraph\bin\halugraph.cmd "%USERPROFILE%\halugraph-test\my-project"
```

PowerShell (`%USERPROFILE%` means nothing there); in Git Bash use the `node …` line above:

```powershell
wip\20261001-135912\halugraph\bin\halugraph.cmd "$env:USERPROFILE\halugraph-test\my-project"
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

**M6 preview: the MCP transport.** This is a PREVIEW built from the uncommitted M6 working tree. The MCP
work is built and adversarially reviewed; the full Windows e2e pass and the docs are still in progress.

### New in this build

- **MCP.** Claude Code and Codex can talk to halugraph through MCP tools instead of the command-line client.
  - Every new project gets `tools/cmd/halugraph-mcp.mjs` (a tiny relay), a `.mcp.json`, the matching
    `.claude/settings.json` entries and a `[mcp_servers.halugraph]` block in `.codex/config.toml`.
  - Claude Code picks the server up after the one-time "trust this folder" question; Codex after its trust
    question.
  - The agent then uses `hello` and loops on `wait_for_event`. All the client commands exist as MCP tools.
  - `get_attachment` shows reference pictures and sketches to the agent directly.
- **"Connected via MCP".** The Agent panel, the Welcome page and the status bar show how the agent is
  connected.
- **The CLI client still works** and stays the fallback.

### Try this

1. Start halugraph on a NEW project folder (older projects do not have the MCP files):
   `node wip/20261001-135912/halugraph/bin/halugraph.js ~/halugraph-test/m6`
2. In the UI: Agent panel (Ctrl+Shift+Y) → **Claude Code** → **Start**, or run `claude` in the project folder
   yourself. Answer the trust question once.
   - In Claude, `/mcp` should list **halugraph** as connected.
   - Then say "Read AGENTS.md and strictly follow it."
   - The Agent panel should read "Connected via MCP".
3. Press F5 and watch the compile run through the MCP tools.
4. Without an agent, check that the relay answers (it prints JSON):
   `cd ~/halugraph-test/m6 && printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"manual","version":"0"}}}' | node tools/cmd/halugraph-mcp.mjs`

### Known gaps in this preview

- The full Windows Playwright pass and the docs for MCP are still running.
- No real model has driven the MCP loop yet (M8). This build is the first real try.
