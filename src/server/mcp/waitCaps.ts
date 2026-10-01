/**
 * How long a blocking MCP tool call (`wait_for_event`, and `ask_user` / `show_dialog` / `dialog_wait`) may
 * block — below the agent CLI's own limits, so a result is never delivered into a call the client already
 * gave up on (spec §6.5 "wait_for_event"):
 *
 *   | client (`clientInfo.name`, any case)            | cap                                             |
 *   |-------------------------------------------------|-------------------------------------------------|
 *   | `claude-code`, auto-background turned off (`0`) | 540 s                                           |
 *   | `claude-code` otherwise                         | 100 s (Claude Code backgrounds a call at 120 s) |
 *   | `codex-mcp-client`                              | `min(540, toolTimeoutSec − 60)`, else 240 s     |
 *   | any other client                                | 50 s                                            |
 *
 * The relay reports `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS` and `HALUGRAPH_MCP_TOOL_TIMEOUT_SEC` from its
 * environment in the `x-halugraph-mcp-env` header (`MCP_ENV_HEADER`, JSON). A Codex tool limit that leaves
 * less than 10 s after the 60 s margin (under 70 s) gives half of the limit (at least 1 s) instead.
 */

export const MAX_CAP_S = 540;
export const CLAUDE_BACKGROUND_CAP_S = 100;
export const CODEX_DEFAULT_CAP_S = 240;
export const CODEX_CAP_MARGIN_S = 60;
export const OTHER_CAP_S = 50;
/** A header longer than this is ignored. */
const MAX_HEADER_LENGTH = 1024;
/** A value longer than this is ignored (the relay cuts values at 64 characters). */
const MAX_VALUE_LENGTH = 64;

/** What the relay reported (raw environment values). */
export interface RelayEnv {
  autoBackgroundMs?: string;
  toolTimeoutSec?: string;
}

function shortScalar(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value.length <= MAX_VALUE_LENGTH) return value;
  return undefined;
}

/** Parse the `x-halugraph-mcp-env` header (untrusted: anything malformed counts as "nothing reported"). */
export function parseRelayEnv(raw: string | string[] | undefined): RelayEnv {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_HEADER_LENGTH) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  const record = parsed as Record<string, unknown>;
  const env: RelayEnv = {};
  const autoBackgroundMs = Object.hasOwn(record, 'autoBackgroundMs') ? shortScalar(record.autoBackgroundMs) : undefined;
  const toolTimeoutSec = Object.hasOwn(record, 'toolTimeoutSec') ? shortScalar(record.toolTimeoutSec) : undefined;
  if (autoBackgroundMs !== undefined) env.autoBackgroundMs = autoBackgroundMs;
  if (toolTimeoutSec !== undefined) env.toolTimeoutSec = toolTimeoutSec;
  return env;
}

/** A positive finite number from an environment value, else undefined. */
function positive(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const n = Number(value.trim());
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** The longest a blocking call of this client may run, in whole seconds (see the module header). */
export function waitCapSeconds(clientName: string | undefined, env: RelayEnv): number {
  const name = (clientName ?? '').trim().toLowerCase();
  if (name === 'claude-code') {
    const raw = env.autoBackgroundMs?.trim();
    return raw !== undefined && raw !== '' && Number(raw) === 0 ? MAX_CAP_S : CLAUDE_BACKGROUND_CAP_S;
  }
  if (name === 'codex-mcp-client') {
    const limit = positive(env.toolTimeoutSec);
    if (limit === undefined) return CODEX_DEFAULT_CAP_S;
    const cap = Math.floor(Math.min(MAX_CAP_S, limit - CODEX_CAP_MARGIN_S));
    return cap >= 10 ? cap : Math.max(1, Math.floor(limit / 2));
  }
  return OTHER_CAP_S;
}
