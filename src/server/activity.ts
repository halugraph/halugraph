/**
 * Agent activity for the cloud's idle rule (M7, spec §13.4, §5.4 `GET /api/activity`). The supervisor reads
 * `GET /api/activity` every 60 s; a workspace whose projects show no activity for `idle.stop_after_min` stops.
 *
 *  - Counts: every agent request — HTTP with `x-halugraph-client: agent` (http.ts) or an MCP `tools/call`
 *    (mcp/session.ts) — except the ones an idle agent makes while it only waits: `hello`, `ping` (the client's
 *    `GET /api/project`), `wait`, `list_events` (`GET /api/agent/events`) and `wait_for_event`. An agent that
 *    only waits for the user is not activity; one that compiles or edits is.
 *  - `AgentActivity` keeps the latest such moment (injected clock; never moves backwards).
 */

/** The client's requests of an idle agent (method + path, lower case, no trailing slash). */
const PASSIVE_REQUESTS = new Set(['post /api/agent/hello', 'post /api/agent/wait', 'get /api/agent/events', 'get /api/project', 'head /api/project']);

/** MCP tools (and client commands) of an idle agent. */
export const PASSIVE_AGENT_TOOLS: readonly string[] = ['hello', 'ping', 'wait', 'list_events', 'wait_for_event'];

/** Does an agent HTTP request (`x-halugraph-client: agent`) count as activity? */
export function isAgentActivityRequest(method: string, path: string): boolean {
  const p = path.toLowerCase().replace(/\/+$/, '');
  return !PASSIVE_REQUESTS.has(`${method.toLowerCase()} ${p}`);
}

/** Does an MCP `tools/call` of `name` count as activity? */
export function isAgentActivityTool(name: unknown): boolean {
  return typeof name !== 'string' || !PASSIVE_AGENT_TOOLS.includes(name);
}

/** The latest agent activity (see the module header). */
export class AgentActivity {
  private last: number | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  note(): void {
    const t = this.now();
    if (this.last === null || t > this.last) this.last = t;
  }

  /** ISO time of the latest activity, or null. */
  lastAt(): string | null {
    return this.last === null ? null : new Date(this.last).toISOString();
  }
}
