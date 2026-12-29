import { describe, expect, it } from 'vitest';
import { contentOf, handleMcp, headerValue, HEADER_MISMATCH, LEGACY_VERSIONS, MODERN_VERSION, UNSUPPORTED_VERSION, type McpContext, type McpHeaders } from './protocol';
import { DATA_MAX_BYTES, SPEECH_MAX_CHARS, type AssistantTool } from './tools';

const tool = (name: string, scope: AssistantTool['scope']): AssistantTool => ({
  name,
  title: name,
  description: name,
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false },
  scope,
  annotations: { readOnlyHint: scope === 'projects:read', destructiveHint: false, idempotentHint: true, openWorldHint: false },
  run: () => ({ speech: 'unused' }),
});
const calls: unknown[] = [];
const ctx = (over: Partial<McpContext> = {}): McpContext => ({
  scopes: ['projects:read', 'projects:work'],
  tools: [tool('t_read', 'projects:read'), tool('t_work', 'projects:work')],
  serverInfo: { name: 'halugraph', title: 'halugraph.test', version: '1' },
  instructions: 'Hi.',
  call: async (t, args) => {
    calls.push([t.name, args]);
    return { speech: 'Done.', data: { ok: true } };
  },
  ...over,
});
const META = 'io.modelcontextprotocol/';
const modern = (method: string, params: Record<string, unknown> = {}, h: McpHeaders = {}, meta: Record<string, unknown> = {}) =>
  handleMcp(
    { jsonrpc: '2.0', id: 7, method, params: { ...params, _meta: { [`${META}protocolVersion`]: MODERN_VERSION, [`${META}clientCapabilities`]: {}, ...meta } } },
    { version: MODERN_VERSION, method, ...(typeof params.name === 'string' ? { name: params.name } : {}), ...h },
    ctx(),
  );
const legacy = (method: string, params?: unknown, version: string | undefined = '2025-11-25', c = ctx()) => handleMcp({ jsonrpc: '2.0', id: 7, method, ...(params === undefined ? {} : { params }) }, version === undefined ? {} : { version }, c);
const err = (a: { status: number; body?: unknown }) => [a.status, (a.body as { error?: { code: number } }).error?.code];
const result = (a: { body?: unknown }) => (a.body as { result: Record<string, any> }).result;

describe('both generations of the protocol', () => {
  it('2025: initialize negotiates, ping and the tools answer without the newer fields', async () => {
    for (const v of LEGACY_VERSIONS) expect(result(await legacy('initialize', { protocolVersion: v, capabilities: {}, clientInfo: {} }, undefined)).protocolVersion).toBe(v);
    const other = result(await legacy('initialize', { protocolVersion: '2024-11-05' }, undefined));
    expect(other).toEqual({ protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'halugraph', title: 'halugraph.test', version: '1' }, instructions: 'Hi.' });
    // a client that sends the version header with initialize already, whatever it says
    expect((await legacy('initialize', { protocolVersion: '2025-06-18' }, '2024-11-05')).status).toBe(200);
    expect(err(await legacy('initialize', {}, undefined))).toEqual([200, -32602]);
    expect(result(await legacy('ping'))).toEqual({});
    expect(Object.keys(result(await legacy('tools/list')))).toEqual(['tools']);
    expect(result(await legacy('tools/call', { name: 't_read' }, '2025-06-18'))).toEqual({ content: [{ type: 'text', text: 'Done.' }, { type: 'text', text: '{"ok":true}' }] });
  });

  it('2026-07-28: discover, the list and a call are complete results with their lifetime', async () => {
    const d = result(await modern('server/discover'));
    expect(d).toMatchObject({ resultType: 'complete', supportedVersions: [MODERN_VERSION, ...LEGACY_VERSIONS], cacheScope: 'public', instructions: 'Hi.' });
    expect(d._meta[`${META}serverInfo`].name).toBe('halugraph');
    const l = result(await modern('tools/list'));
    expect([l.resultType, l.cacheScope, l.ttlMs > 0, l.tools.length]).toEqual(['complete', 'private', true, 2]);
    expect(Object.keys(l.tools[0])).toEqual(['name', 'title', 'description', 'inputSchema', 'annotations']);
    for (const r of [d, l, result(await modern('tools/call', { name: 't_read' }))]) expect(r._meta).toEqual({ [`${META}serverInfo`]: { name: 'halugraph', title: 'halugraph.test', version: '1' } });
    expect(result(await modern('tools/call', { name: 't_read', arguments: { text: 'x' } }))).toMatchObject({ resultType: 'complete', content: [{ text: 'Done.' }, {}] });
    expect(calls.at(-1)).toEqual(['t_read', { text: 'x' }]);
  });

  it('unknown methods: 404 for the newer, an answered error for the older', async () => {
    for (const m of ['initialize', 'ping', 'resources/list', '__proto__']) expect(err(await modern(m)), m).toEqual([404, -32601]);
    for (const m of ['server/discover', 'resources/list', 'prompts/list']) expect(err(await legacy(m)), m).toEqual([200, -32601]);
  });

  it('versions: an unknown one, a missing header, a header that says something else', async () => {
    const unknown = await legacy('tools/list', undefined, '2024-11-05');
    expect(err(unknown)).toEqual([400, UNSUPPORTED_VERSION]);
    expect((unknown.body as { error: { data: unknown } }).error.data).toEqual({ supported: [MODERN_VERSION, ...LEGACY_VERSIONS], requested: '2024-11-05' });
    const missing = await handleMcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, {}, ctx());
    expect((missing.body as { error: { data: { requested: string } } }).error.data.requested).toBe('2025-03-26');
    expect(err(await modern('tools/list', {}, { version: '2025-11-25' }))).toEqual([400, HEADER_MISMATCH]);
    expect(err(await modern('tools/list', {}, { version: undefined }))).toEqual([400, HEADER_MISMATCH]);
    expect(err(await modern('tools/list', {}, { version: '2099-01-01' }, { [`${META}protocolVersion`]: '2099-01-01' }))).toEqual([400, UNSUPPORTED_VERSION]);
    expect(err(await legacy('tools/list', undefined, MODERN_VERSION))).toEqual([400, -32602]); // the header alone
    expect(err(await modern('tools/list', {}, {}, { [`${META}clientCapabilities`]: undefined }))).toEqual([400, -32602]);
    expect(err(await modern('tools/list', {}, {}, { [`${META}protocolVersion`]: 7 }))).toEqual([400, -32602]);
  });

  it('Mcp-Method and Mcp-Name must repeat the body', async () => {
    expect(err(await modern('tools/list', {}, { method: 'tools/call' }))).toEqual([400, HEADER_MISMATCH]);
    expect(err(await modern('tools/list', {}, { method: undefined }))).toEqual([400, HEADER_MISMATCH]);
    expect(err(await modern('tools/call', { name: 't_read' }, { name: 't_work' }))).toEqual([400, HEADER_MISMATCH]);
    expect(err(await modern('tools/call', { name: 't_read' }, { name: undefined }))).toEqual([400, HEADER_MISMATCH]);
    expect((await modern('tools/call', { name: 't_read' }, { name: `=?base64?${Buffer.from('t_read').toString('base64')}?=` })).status).toBe(200);
    expect([headerValue('a'), headerValue('=?base64?w7Y=?='), headerValue('=?base64?/w==?=')]).toEqual(['a', 'ö', null]);
    // the markers are lower case
    expect(headerValue('=?BASE64?w7Y=?=')).toBe('=?BASE64?w7Y=?=');
  });

  it('a notification gets 202 and no body, whatever it is', async () => {
    for (const m of ['notifications/initialized', 'notifications/cancelled', 'x']) expect(await handleMcp({ jsonrpc: '2.0', method: m }, {}, ctx())).toEqual({ status: 202 });
  });

  it('batches, posted answers and broken shapes are refused', async () => {
    for (const m of [[], [{ jsonrpc: '2.0', id: 1, method: 'ping' }], null, 'x', 1, {}, { jsonrpc: '1.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 1, result: {} }, { jsonrpc: '2.0', id: null, method: 'ping' }, { jsonrpc: '2.0', id: 1.5, method: 'ping' }, { jsonrpc: '2.0', id: {}, method: 'ping' }]) {
      const r = await handleMcp(m, { version: '2025-11-25' }, ctx());
      expect(err(r), JSON.stringify(m)).toEqual([400, -32600]);
      expect(r.body, JSON.stringify(m)).not.toHaveProperty('id'); // none that could be read: left out, never null
    }
    expect(err(await legacy('ping', []))).toEqual([400, -32602]);
  });

  it('tools: unknown ones, wrong arguments, a cursor', async () => {
    expect(err(await legacy('tools/call', { name: 'nope' }))).toEqual([200, -32602]);
    expect(err(await legacy('tools/call', {}))).toEqual([200, -32602]);
    for (const name of [{}, { toString: 1, valueOf: 1 }, ['t_read'], 7, null]) expect(err(await legacy('tools/call', { name })), JSON.stringify(name)).toEqual([200, -32602]);
    for (const args of [[], 'x', 7]) expect(err(await legacy('tools/call', { name: 't_read', arguments: args })), JSON.stringify(args)).toEqual([200, -32602]);
    // wrong arguments of a known tool: a result the assistant's model reads, so that it can correct itself
    const before = calls.length;
    for (const [args, word] of [[{ other: 1 }, 'other'], [{ text: 1 }, 'text']] as const) {
      const r = result(await legacy('tools/call', { name: 't_read', arguments: args }));
      expect([r.isError, r.content.length, r.content[0].text.includes(word)], JSON.stringify(args)).toEqual([true, 1, true]);
    }
    expect(calls.length).toBe(before);
    expect(err(await legacy('tools/list', { cursor: 'x' }))).toEqual([200, -32602]);
    const long = await legacy('tools/call', { name: 't_read', arguments: { ['x'.repeat(9000)]: 1 } });
    expect(JSON.stringify(long.body).length).toBeLessThan(600);
  });

  it('a connection sees and calls only what it may; beyond that it is told the scope', async () => {
    const c = ctx({ scopes: ['projects:read'] });
    expect(result(await legacy('tools/list', undefined, '2025-11-25', c)).tools.map((t: AssistantTool) => t.name)).toEqual(['t_read']);
    const r = await legacy('tools/call', { name: 't_work' }, '2025-11-25', c);
    expect([r.status, r.needs]).toEqual([403, ['projects:read', 'projects:work']]);
  });

  it('a result has at most 500 spoken characters and 6 KB of data', () => {
    const r = contentOf({ speech: '👍'.repeat(600), data: { a: 1 }, isError: true }) as { content: { text: string }[]; isError: boolean };
    expect([Array.from(r.content[0].text).length, r.content[0].text.endsWith('👍…'), r.isError]).toEqual([SPEECH_MAX_CHARS, true, true]);
    const big = contentOf({ speech: 'x', data: 'y'.repeat(DATA_MAX_BYTES) }) as { content: unknown[]; isError: boolean };
    expect([big.content.length, big.isError]).toEqual([1, true]);
  });
});
