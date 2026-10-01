# halugraph wip build 20261001-174528 — M6 MCP transport

Built from commit `220b59b` (+ uncommitted changes) on 2026-10-01T14:45:29.046Z.

## Run it

Requirements: Node ≥ 22, git, python3 ≥ 3.8 (Windows: Git for Windows and Python from python.org — `py` or
`python` on PATH). No `npm install` needed — the server is a single bundled file.

```bash
node wip/20261001-174528/halugraph/bin/halugraph.js ~/halugraph-test/my-project
# optional flags: --port 4747 --host 127.0.0.1 --no-open
```

Windows — Command Prompt (cmd.exe):

```bat
wip\20261001-174528\halugraph\bin\halugraph.cmd "%USERPROFILE%\halugraph-test\my-project"
```

PowerShell (`%USERPROFILE%` means nothing there); in Git Bash use the `node …` line above:

```powershell
wip\20261001-174528\halugraph\bin\halugraph.cmd "$env:USERPROFILE\halugraph-test\my-project"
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

**Milestone M6: the MCP transport.** This is the final M6 build, adversarially reviewed and verified on Linux and
real Windows.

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
   `node wip/20261001-174528/halugraph/bin/halugraph.js ~/halugraph-test/m6`
2. In the UI: Agent panel (Ctrl+Shift+Y) → **Claude Code** → **Start**, or run `claude` in the project folder
   yourself. Answer the trust question once.
   - In Claude, `/mcp` should list **halugraph** as connected.
   - Then say "Read AGENTS.md and strictly follow it."
   - The Agent panel should read "Connected via MCP".
3. Press F5 and watch the compile run through the MCP tools.
4. Without an agent, check that the relay answers (it prints JSON):
   `cd ~/halugraph-test/m6 && printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"manual","version":"0"}}}' | node tools/cmd/halugraph-mcp.mjs`

### Known gaps

- No real model has driven the MCP loop in tests yet (that is M8). This build is the first real try.
- Projects created before this build have no MCP files and keep using the command-line client.
- Codex: if Codex gives up on a call (its `tool_timeout_sec`), an event arriving before its next call can be
  lost. The project's settings (600 s each side) keep that from happening.

### Test status

| | Linux | real Windows |
|---|---|---|
| typecheck | clean | clean |
| vitest | 8175 passed | 8166 passed |
| python | 335 run | 335 run |
| Playwright | 256 passed | 254 passed, 2 platform skips |
