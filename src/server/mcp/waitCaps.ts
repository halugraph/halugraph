/**
 * How long a blocking MCP tool call (`wait_for_event`, and `ask_user` / `show_dialog` / `dialog_wait`) may
 * block — below the agent CLI's own limits, so a result is never delivered into a call the client already
 * gave up on (spec §6.5 "wait_for_event"; waitCaps.test.ts requires this table to be the spec's):
 *
 *   | client | cap |
 *   |---|---|
 *   | `claude-code`, auto-background turned off (`0`) | 540 s |
 *   | `claude-code` otherwise | 100 s |
 *   | `codex-mcp-client` | `min(540, toolTimeoutSec − 60)` (a limit under 70 s: half of it, at least 1 s), else 240 s |
 *   | `opencode` | `min(540, toolTimeoutSec − 60)` (a limit under 70 s: half of it, at least 1 s), else 50 s |
 *   | any other client | 50 s |
 *
 * The client is its `clientInfo.name` from `initialize` (any letter case, trimmed; the exact name only). Claude Code
 * moves a call that runs longer than 120 s to the background unless `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS` is `0`
 * (hence 100 s). Codex cuts a call after `tool_timeout_sec` (0.160.0 and older without a cancel). *(OpenCode)* OpenCode cuts a call after
 * its per-server `timeout` (else the MCP SDK's 60 s), restarted by every progress notification, and then cancels it;
 * without a reported limit it gets 50 s, below the 60 s default without relying on progress (tools.ts sends progress
 * every 15 s). The seeded `opencode.json` reports 600 (`environment`) next to its `timeout: 600000`.
 *
 * The relay reports `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS` and `HALUGRAPH_MCP_TOOL_TIMEOUT_SEC` from its
 * environment in the `x-halugraph-mcp-env` header (`MCP_ENV_HEADER`, JSON). A tool limit that leaves less than
 * 10 s after the 60 s margin (under 70 s) gives half of the limit (at least 1 s) instead (`limitCap`, the same for
 * Codex and OpenCode).
 */

export const MAX_CAP_S = 540;
export const CLAUDE_BACKGROUND_CAP_S = 100;
export const CODEX_DEFAULT_CAP_S = 240;
/** The margin kept below a client's reported tool limit (Codex `tool_timeout_sec`, OpenCode `timeout`). */
export const TOOL_TIMEOUT_MARGIN_S = 60;
/** The name TOOL_TIMEOUT_MARGIN_S had before OpenCode shared it (an alias, kept for existing imports). */
export const CODEX_CAP_MARGIN_S = TOOL_TIMEOUT_MARGIN_S;
/** *(OpenCode)* Without a reported limit: below the MCP SDK's 60 s request timeout, which OpenCode keeps then. */
export const OPENCODE_DEFAULT_CAP_S = 50;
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

/**
 * The cap under a reported tool limit (seconds): `min(540, limit − 60)`; a limit under 70 s leaves less than 10 s,
 * so half of it (at least 1 s) instead — always shorter than the limit, except at the 1 s floor.
 */
function limitCap(limit: number): number {
  const cap = Math.floor(Math.min(MAX_CAP_S, limit - TOOL_TIMEOUT_MARGIN_S));
  return cap >= 10 ? cap : Math.max(1, Math.floor(limit / 2));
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
    return limit === undefined ? CODEX_DEFAULT_CAP_S : limitCap(limit);
  }
  if (name === 'opencode') {
    const limit = positive(env.toolTimeoutSec);
    return limit === undefined ? OPENCODE_DEFAULT_CAP_S : limitCap(limit);
  }
  return OTHER_CAP_S;
}
