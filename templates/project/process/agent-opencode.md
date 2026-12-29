# OpenCode — notes for this project

Lead agent only — a subagent ignores this file. `opencode.json` loads it (its `instructions`) next to
`AGENTS.md`, the manual, which wins where they differ; this file adds only what is particular to OpenCode.

- **Your `bash` tool's `timeout`** is in milliseconds, with no maximum: 600000 wherever the manual says so.
- **halugraph's MCP tools** are `halugraph_<tool>` (`tools/doc/halugraph-mcp.md`).
- **Permissions:** `opencode.json` allows the client, npm, node and everyday file commands, and refuses global,
  Python and browser installs and another agent's run; anything else asks the artist in your terminal tab, and
  the work waits for that answer.
- **Subagents** run in the foreground only (`process/compile.md` Step 4): no halugraph background tasks.
