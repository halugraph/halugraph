/**
 * *(plugins, spec §9.1, §11.2)* The Claude Code guards of every e2e and cloud test server (e2e/project.ts `worldEnv`,
 * e2e/cloud.ts's gateway), beside the OpenCode guards (./opencodeGuards.ts): a test server, its terminals and a real
 * `claude` started there by mistake see no model sign-in and no provider switch of the developer's —
 * `ANTHROPIC_*` (API key, auth token, base URL, model, Foundry …), `CLAUDE_CODE_OAUTH_TOKEN`, Bedrock / Vertex /
 * Foundry (`CLAUDE_CODE_USE_*`, `AWS_*`, `GOOGLE_*`, `CLOUD_ML_REGION`, `VERTEX_REGION_*`) — and no Claude Code
 * setting (`CLAUDE_*`: `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_SYNC_PLUGIN_INSTALL`, which halugraph's terminals set
 * themselves …), nor what a Claude Code the test run itself is in gives its children (`CLAUDECODE`,
 * `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_MESSAGING_SOCKET`, `CLAUDE_PID` …: a nested `claude` refuses to start or
 * reaches that session). A test that runs the real CLI on purpose (e2e/claude-plugins-tui.spec.ts) sets its own fake
 * base URL and dummy key after the guards. Plus `CLAUDE_GUARD_ENV`: no self-update.
 *
 * `withAgentGuards(env)` = both guards (this and the OpenCode ones of ./opencodeGuards.ts): what every test server's
 * environment goes through (e2e `worldEnv` / `gatewayEnv`, og-shot.spec.ts's CLI, the cloud harness's wsd).
 *
 * Pure: no Node API, no DOM (the Playwright side loads it).
 */
import { withOpencodeGuards } from './opencodeGuards';

/** The guard: a real `claude` reached by mistake never updates itself. Sets no model, key, base URL or plugin switch. */
export const CLAUDE_GUARD_ENV: Readonly<{ DISABLE_AUTOUPDATER: string }> = Object.freeze({ DISABLE_AUTOUPDATER: '1' });

/** Name prefixes of the dropped variables (upper case). */
const DROPPED_PREFIXES: readonly string[] = ['ANTHROPIC_', 'CLAUDE_', 'AWS_', 'GOOGLE_', 'VERTEX_REGION_'];
/** Dropped names (upper case). */
const DROPPED_NAMES: readonly string[] = ['CLAUDECODE', 'CLOUD_ML_REGION'];

/** A sign-in, provider switch or Claude Code setting (see the module header) — in any letter case, as Windows spells it. */
function dropped(name: string): boolean {
  const upper = name.toUpperCase();
  return DROPPED_NAMES.includes(upper) || DROPPED_PREFIXES.some((p) => upper.startsWith(p));
}

/** `env` without the developer's Claude Code sign-ins, providers and settings, plus `CLAUDE_GUARD_ENV`. `env` is not changed. */
export function withClaudeGuards(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) if (!dropped(k) && !(k.toUpperCase() in CLAUDE_GUARD_ENV)) out[k] = v;
  return { ...out, ...CLAUDE_GUARD_ENV };
}

/** Both guards: `withClaudeGuards(withOpencodeGuards(env))` (see the module header). `env` is not changed. */
export function withAgentGuards(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return withClaudeGuards(withOpencodeGuards(env));
}
