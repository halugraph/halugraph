/**
 * The size budget of `templates/project/AGENTS.md`, in UTF-8 bytes — one constant for every test that caps it
 * (`templates.test.ts`, `mcp-template.test.ts`, `compile-guidelines.test.ts`). The manual is loaded into every agent
 * session (Claude Code through CLAUDE.md; Codex and OpenCode read it natively, Codex only its first 32 KiB), so
 * every byte costs context in every session: keep it lean and put details into `process/` and `tools/doc/`.
 *
 * History: 18000 until M4; 19500 with M5's §12 Codex, M6's §13 MCP tools and M7's browser rule (§8); 19700 with
 * OpenCode (§1 tool names and hello name, §7 `opencode.json`, §13 tool names — 19569 bytes then; spec D10).
 */
export const AGENTS_MD_BUDGET = 19700;
