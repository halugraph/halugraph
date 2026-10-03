/**
 * How long a blocking MCP call may run (spec §6.5 "wait_for_event", the client table): from the client's
 * `clientInfo.name` and the relay's `x-halugraph-mcp-env` header. *(OpenCode)* The `opencode` row, and the table
 * in waitCaps.ts's header equal to the spec's (read from docs/spec.md).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CODEX_CAP_MARGIN_S, MAX_CAP_S, OPENCODE_DEFAULT_CAP_S, TOOL_TIMEOUT_MARGIN_S, parseRelayEnv, waitCapSeconds } from './waitCaps';

const HERE = path.dirname(fileURLToPath(import.meta.url));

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
    // *(OpenCode)* the Codex formula with the relay's limit (opencode.json reports 600), else 50 s (under the SDK's 60 s)
    ['opencode', { toolTimeoutSec: '600' }, 540],
    ['OpenCode', { toolTimeoutSec: '600' }, 540],
    [' opencode ', { toolTimeoutSec: '600' }, 540],
    ['OPENCODE', { toolTimeoutSec: '600' }, 540],
    ['opencode', { toolTimeoutSec: '300' }, 240],
    ['opencode', { toolTimeoutSec: '100000' }, 540],
    ['opencode', { toolTimeoutSec: '90' }, 30],
    ['opencode', { toolTimeoutSec: '65' }, 32],
    ['opencode', { toolTimeoutSec: '30' }, 15],
    ['opencode', { toolTimeoutSec: '1' }, 1],
    ['opencode', { toolTimeoutSec: '1.5' }, 1],
    ['opencode', {}, 50],
    ['opencode', { toolTimeoutSec: '' }, 50],
    ['opencode', { toolTimeoutSec: 'abc' }, 50],
    ['opencode', { toolTimeoutSec: '-5' }, 50],
    ['opencode', { toolTimeoutSec: '0' }, 50],
    ['opencode', { autoBackgroundMs: '0' }, 50], // Claude Code's variable means nothing to OpenCode
    ['opencode-ai', { toolTimeoutSec: '600' }, 50], // the exact name only, like the other rows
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

  it('(OpenCode) one margin for both limits (the Codex name kept as an alias), and 50 s without a reported limit', () => {
    expect(TOOL_TIMEOUT_MARGIN_S).toBe(60);
    expect(CODEX_CAP_MARGIN_S).toBe(TOOL_TIMEOUT_MARGIN_S);
    expect(OPENCODE_DEFAULT_CAP_S).toBe(50);
    expect(OPENCODE_DEFAULT_CAP_S).toBeLessThan(60); // the MCP SDK's default request timeout, which OpenCode keeps without a config
  });

  it('(OpenCode) a limit is never exceeded, for Codex and OpenCode alike: the cap stays below every limit it was derived from', () => {
    for (const client of ['codex-mcp-client', 'opencode']) {
      for (let limit = 1; limit <= 1200; limit++) {
        const cap = waitCapSeconds(client, { toolTimeoutSec: String(limit) });
        expect(cap, `${client} ${limit}`).toBeGreaterThanOrEqual(1);
        expect(cap, `${client} ${limit}`).toBeLessThanOrEqual(MAX_CAP_S);
        if (limit > 1) expect(cap, `${client} ${limit}`).toBeLessThan(limit);
      }
    }
  });
});

/** The rows of the first `| client | cap |` table after `marker` in `text` (`prefix` stripped from each line), normalized. */
function capTable(text: string, marker: string, prefix: RegExp): string[][] {
  const lines = text.slice(text.indexOf(marker)).split('\n').map((l) => l.replace(prefix, '').trim());
  const start = lines.findIndex((l) => /^\|\s*client\s*\|\s*cap\s*\|$/.test(l));
  expect(start, `the table after ${marker}`).toBeGreaterThanOrEqual(0);
  const rows: string[][] = [];
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith('|')) break;
    rows.push(
      line
        .slice(1, -1)
        .split('|')
        .map((cell) => cell.replace(/\*\([^)]*\)\*\s*/g, '').replace(/\s+/g, ' ').trim()),
    );
  }
  return rows;
}

describe('(OpenCode) the table in the module header is the spec\'s', () => {
  it('the same rows, in the same order, as spec §6.5 "wait_for_event" (the spec\'s *(tags)* aside)', () => {
    const spec = fs.readFileSync(path.resolve(HERE, '..', '..', '..', 'docs', 'spec.md'), 'utf8');
    const header = fs.readFileSync(path.join(HERE, 'waitCaps.ts'), 'utf8');
    const fromSpec = capTable(spec, '**`wait_for_event`** — the client limits', /^\s*/);
    const fromHeader = capTable(header.slice(0, header.indexOf('*/')), '/**', /^\s*\*\s?/);
    expect(fromSpec.map((r) => r[0])).toEqual(['`claude-code`, auto-background turned off (`0`)', '`claude-code` otherwise', '`codex-mcp-client`', '`opencode`', 'any other client']);
    expect(fromHeader).toEqual(fromSpec);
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
