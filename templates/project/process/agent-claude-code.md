# Claude Code — notes for this project

Lead agent only — a subagent ignores this file. `CLAUDE.md` loads it next to `AGENTS.md`, the manual, which
wins where they differ; this file adds only what is particular to Claude Code.

- **The Bash tool's timeout** is in milliseconds, at most 600000: give every halugraph call that blocks the
  full 600000 (`AGENTS.md` names them).
- **halugraph's MCP tools** are `mcp__halugraph__<tool>` (`tools/doc/halugraph-mcp.md`). `.claude/settings.json`
  turns Claude Code's auto-background off for them; a halugraph call "moved to the background" anyway means
  that setting is not in effect (an untrusted folder?): tell the user once.
- **Background work:** the Agent tool with `run_in_background: true` (one worker), or the Workflow tool for several
  phases when you have it. Note which one has which halugraph task, so that you can stop it. One that ended without
  closing its task: close the task yourself, or start another with the same prompt.
- **Windows:** the Bash tool (Git Bash), never the PowerShell tool.
