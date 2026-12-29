# Codex — notes for this project

Lead agent only — a subagent ignores this file. Codex reads only `AGENTS.md` by itself; its Codex section holds
the rules the loop needs, and this file explains them and adds the rest. `AGENTS.md` wins where they differ.

- **Why 280 s:** Codex returns from a command after about 10 s and then polls it, each poll at most 300 s. A
  wait of 280 s ends inside one poll; a command still running is the one you poll — never a second one.
- **The sandbox:** commands run in Codex's `workspace-write` sandbox, without network — halugraph on this
  computer included. `.codex/rules/halugraph.rules` lets exactly the client out, but Codex reads `.codex/` only in
  a folder the user trusted; until then the client fails with exit code `2`. Anything else outside the sandbox
  (npm installing packages) is asked for first.
- **halugraph's MCP tools** (trusted folder only) are `mcp__halugraph` (`tools/doc/halugraph-mcp.md`); their
  wait returns before Codex's tool limit by itself.
- **Subagents:** Codex cannot start them — write the modules one by one, without asking (`process/compile.md`
  Step 4); no halugraph background tasks.
