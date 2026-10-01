/**
 * How long a blocking MCP call may run (spec §6.5 "wait_for_event", the client table): from the client's
 * `clientInfo.name` and the relay's `x-halugraph-mcp-env` header.
 */
import { CODEX_CAP_MARGIN_S, MAX_CAP_S, parseRelayEnv, waitCapSeconds } from './waitCaps';

describe('waitCapSeconds — the spec table, pinned', () => {
  it.each([
    ['claude-code', { autoBackgroundMs: '0' }, 540],
    ['claude-code', { autoBackgroundMs: ' 0 ' }, 540],
    ['claude-code', { autoBackgroundMs: '00' }, 540],
    ['claude-code', { autoBackgroundMs: '120000' }, 100],
    ['claude-code', { autoBackgroundMs: '' }, 100], // empty ≠ 0: Claude keeps its default
    ['claude-code', { autoBackgroundMs: 'off' }, 100],
    ['claude-code', {}, 100],
    ['Claude-Code', { autoBackgroundMs: '0' }, 540], // names compare without case
    ['codex-mcp-client', { toolTimeoutSec: '600' }, 540],
    ['codex-mcp-client', { toolTimeoutSec: '300' }, 240],
    ['codex-mcp-client', { toolTimeoutSec: '200' }, 140],
    ['codex-mcp-client', { toolTimeoutSec: '100000' }, 540],
    ['codex-mcp-client', {}, 240],
    ['codex-mcp-client', { toolTimeoutSec: 'abc' }, 240],
    ['codex-mcp-client', { toolTimeoutSec: '-5' }, 240],
    ['codex-mcp-client', { toolTimeoutSec: '0' }, 240],
    ['codex-mcp-client', { toolTimeoutSec: '90' }, 30],
    // a tool limit that leaves less than 10 s after the margin: half of it (at least 1 s), never ≥ the limit
    ['codex-mcp-client', { toolTimeoutSec: '65' }, 32],
    ['codex-mcp-client', { toolTimeoutSec: '30' }, 15],
    ['codex-mcp-client', { toolTimeoutSec: '1' }, 1],
    ['codex-mcp-client', { toolTimeoutSec: '1.5' }, 1],
    ['my-own-client', { autoBackgroundMs: '0', toolTimeoutSec: '600' }, 50],
    ['', {}, 50],
    [undefined, {}, 50],
  ] as const)('%s %j → %d s', (name, env, cap) => {
    expect(waitCapSeconds(name, env)).toBe(cap);
  });

  it('never above 540 s, and the Codex margin is 60 s', () => {
    expect(MAX_CAP_S).toBe(540);
    expect(CODEX_CAP_MARGIN_S).toBe(60);
  });
});

describe('parseRelayEnv — the header is untrusted text', () => {
  it('reads the two known keys (strings or numbers)', () => {
    expect(parseRelayEnv('{"autoBackgroundMs":"0","toolTimeoutSec":"600"}')).toEqual({ autoBackgroundMs: '0', toolTimeoutSec: '600' });
    expect(parseRelayEnv('{"autoBackgroundMs":0,"toolTimeoutSec":600}')).toEqual({ autoBackgroundMs: '0', toolTimeoutSec: '600' });
  });

  it.each([undefined, '', 'nope', '[]', 'null', '"0"', '{"autoBackgroundMs":{"x":1}}', '{"other":"1"}'])('%j → {}', (raw) => {
    expect(parseRelayEnv(raw)).toEqual({});
  });

  it('ignores a repeated header, an oversized one and values that are not short scalars', () => {
    expect(parseRelayEnv(['{"autoBackgroundMs":"0"}', '{"autoBackgroundMs":"1"}'])).toEqual({});
    expect(parseRelayEnv(`{"autoBackgroundMs":"0","pad":"${'x'.repeat(5000)}"}`)).toEqual({});
    expect(parseRelayEnv(`{"toolTimeoutSec":"${'9'.repeat(65)}"}`)).toEqual({});
    expect(parseRelayEnv(`{"toolTimeoutSec":"${'9'.repeat(64)}"}`)).toEqual({ toolTimeoutSec: '9'.repeat(64) }); // the relay's own cut
    expect(parseRelayEnv('{"__proto__":{"autoBackgroundMs":"0"}}')).toEqual({});
  });
});
