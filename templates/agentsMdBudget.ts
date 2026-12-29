/**
 * The size budgets of the project template's agent manual, in UTF-8 bytes — one place for every test that caps them
 * (`templates.test.ts`, `mcp-template.test.ts`, `compile-guidelines.test.ts`, `manual.test.ts`). The manual is loaded
 * into every agent session (Claude Code through CLAUDE.md; Codex and OpenCode read AGENTS.md natively, Codex only its
 * first 32 KiB; the planned Antigravity support would cut a rule file at 24,000 bytes), so every byte costs context in
 * every session: keep it lean and put details into `process/` and `tools/doc/`.
 *
 * History: 18000 until M4; 19500 with M5's §12 Codex, M6's §13 MCP tools and M7's browser rule (§8); 19700 with
 * OpenCode (§1 tool names and hello name, §7 `opencode.json`, §13 tool names — 19569 bytes then; spec D10);
 * *(manual split, spec §2.3)* 15500: AGENTS.md is the loop plus an index, the client's command table moved to
 * `process/client.md` and each agent's own notes to `process/agent-<agent>.md` (15015 bytes then, leaving room for the
 * known additions: skills about 102, Antigravity about 100); *(discussion first)* 15488 with background tasks (spec
 * §6.6); *(graphs by default)* 17000 (16218 bytes with the first), room for working in graphs and for the project's knowledge. The same numbers are in
 * spec §2.3 and `templates/AGENTS.md` (`manual.test.ts` compares them).
 */
export const AGENTS_MD_BUDGET = 17000;

/** *(manual split)* Each `process/agent-<agent>.md` (spec §2.3). */
export const AGENT_NOTES_BUDGET = 1600;

/** *(manual split)* `process/client.md`, the moved command table (spec §2.3). 4000 until *(graphs by default)*. */
export const CLIENT_MD_BUDGET = 4600;

/** *(graphs by default)* `process/graphs.md`: what the agent draws and the operations of `edit`, read on demand (spec §2.3). */
export const GRAPHS_MD_BUDGET = 9600;

/**
 * *(manual split)* What one agent starts a session with — AGENTS.md plus its loader and its notes — stays under the
 * budget AGENTS.md alone had before the split, so no agent loads more manual than before (spec §2.3).
 */
export const SESSION_MANUAL_BUDGET = 19700;

/**
 * *(manual split, spec §2.3)* Each agent's notes and how that agent gets them. A row per agent with notes; the
 * Antigravity build adds its row. `mcpPrefix` is how the agent's tool list spells halugraph's tools.
 */
export const AGENT_NOTES: readonly {
  agent: string;
  file: string;
  /** How the notes reach the agent: a loader file of the template, or `AGENTS.md` (§12 names them). */
  loader: 'CLAUDE.md' | 'opencode.json' | 'AGENTS.md';
  mcpPrefix: string;
}[] = [
  { agent: 'Claude Code', file: 'process/agent-claude-code.md', loader: 'CLAUDE.md', mcpPrefix: 'mcp__halugraph__' },
  { agent: 'OpenCode', file: 'process/agent-opencode.md', loader: 'opencode.json', mcpPrefix: 'halugraph_' },
  { agent: 'Codex', file: 'process/agent-codex.md', loader: 'AGENTS.md', mcpPrefix: 'mcp__halugraph' },
];
