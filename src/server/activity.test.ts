/**
 * Agent activity for the cloud's idle rule (spec §13.4, §5.4 `GET /api/activity`): which agent requests count
 * (everything but hello, ping, wait, list_events, wait_for_event — over the client or MCP) and the tracker.
 */
import { AgentActivity, isAgentActivityRequest, isAgentActivityTool } from './activity';

describe('isAgentActivityRequest (client requests carrying x-halugraph-client: agent)', () => {
  it.each([
    ['POST', '/api/agent/hello', false],
    ['POST', '/api/agent/wait', false],
    ['GET', '/api/agent/events', false],
    ['GET', '/api/project', false], // ping / info
    ['HEAD', '/api/project', false],
    ['POST', '/api/agent/hello/', false],
    ['POST', '/API/Agent/Wait', false],
    ['POST', '/api/compile/start', true],
    ['POST', '/api/compile/progress', true],
    ['GET', '/api/graph', true],
    ['PUT', '/api/graph', true],
    ['POST', '/api/agent/notify', true],
    ['POST', '/api/dialogs', true],
    ['GET', '/api/dialogs/d1', true],
    ['GET', '/api/agent/wait', true], // not the wait route
    ['POST', '/api/project', true],
    ['GET', '/', true],
  ] as const)('%s %s → %s', (method, path, counts) => {
    expect(isAgentActivityRequest(method, path)).toBe(counts);
  });
});

describe('isAgentActivityTool (MCP tools/call)', () => {
  it.each([
    ['hello', false],
    ['ping', false],
    ['wait', false],
    ['list_events', false],
    ['wait_for_event', false],
    ['compile_start', true],
    ['get_graph', true],
    ['notify', true],
    ['ask_user', true],
    ['', true],
  ] as const)('%s → %s', (name, counts) => {
    expect(isAgentActivityTool(name)).toBe(counts);
  });

  it('a missing or odd name counts (it is still a call)', () => {
    expect(isAgentActivityTool(undefined)).toBe(true);
    expect(isAgentActivityTool(42)).toBe(true);
  });
});

describe('AgentActivity', () => {
  it('null until noted; then the ISO time of the latest note', () => {
    let now = Date.UTC(2026, 9, 1, 10, 0, 0);
    const a = new AgentActivity(() => now);
    expect(a.lastAt()).toBeNull();
    a.note();
    expect(a.lastAt()).toBe('2026-10-01T10:00:00.000Z');
    now += 61_000;
    a.note();
    expect(a.lastAt()).toBe('2026-10-01T10:01:01.000Z');
  });

  it('never goes back in time (a clock step backwards keeps the later note)', () => {
    let now = Date.UTC(2026, 9, 1, 10, 0, 0);
    const a = new AgentActivity(() => now);
    a.note();
    now -= 5000;
    a.note();
    expect(a.lastAt()).toBe('2026-10-01T10:00:00.000Z');
  });
});
