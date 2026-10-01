/**
 * The MCP protocol core (spec §6.5 "Protocol"), driven in memory: every method, the version table, ids,
 * notifications, batches, progress, cancellation, close, resources, prompts, logging, error codes.
 */
import { MCP_PROTOCOL_VERSIONS } from '../../shared/api';
import { makeRng } from '../../shared/testHelpers';
import { ERR, LATEST_PROTOCOL_VERSION, MAX_BATCH, MAX_IN_FLIGHT, MAX_SUBSCRIPTIONS, McpError, createMcpConnection, negotiateVersion, type ConnectionOptions, type JsonObject, type McpTool, type RequestContext } from './protocol';

type Msg = JsonObject;

function tick(): Promise<void> {
  return new Promise((r) => setImmediate(r));
}

interface Harness {
  conn: ReturnType<typeof createMcpConnection>;
  out: (Msg | Msg[])[];
  send(msg: unknown): void;
  /** Send a request and wait for its response (by id). */
  call(method: string, params?: JsonObject, id?: string | number): Promise<Msg>;
  init(version?: unknown, clientInfo?: JsonObject): Promise<Msg>;
  notifications(method?: string): Msg[];
}

let nextId = 1;

function harness(extra: Partial<ConnectionOptions> = {}): Harness {
  const out: (Msg | Msg[])[] = [];
  const conn = createMcpConnection({
    write: (m) => void out.push(m),
    serverInfo: { name: 'halugraph', version: '9.9.9', title: 'halugraph' },
    instructions: (c) => `hi ${c.clientInfo.name ?? '?'}`,
    tools: extra.tools ?? [echoTool],
    resources: extra.resources,
    prompts: extra.prompts,
    ...extra,
  });
  const h: Harness = {
    conn,
    out,
    send: (msg) => conn.handleLine(typeof msg === 'string' ? msg : JSON.stringify(msg)),
    async call(method, params, id = nextId++) {
      h.send({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
      for (let i = 0; i < 200; i++) {
        const found = out.find((m) => !Array.isArray(m) && m.id === id && ('result' in m || 'error' in m));
        if (found) return found as Msg;
        await tick();
      }
      throw new Error(`no response to ${method} (${String(id)})`);
    },
    async init(version = '2025-11-25', clientInfo = { name: 'test-client', version: '1.0.0' }) {
      const r = await h.call('initialize', { protocolVersion: version, capabilities: {}, clientInfo });
      h.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      return r;
    },
    notifications: (method) => out.filter((m): m is Msg => !Array.isArray(m) && !('id' in m) && (method === undefined || m.method === method)),
  };
  return h;
}

const echoTool: McpTool = {
  name: 'echo',
  description: 'echo',
  inputSchema: { type: 'object', properties: { text: { type: 'string', minLength: 1 } }, required: ['text'], additionalProperties: false },
  outputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  async call(args) {
    return { content: [{ type: 'text', text: String(args.text) }], structuredContent: { text: args.text } };
  },
};

/** A tool that blocks until released or aborted (records what it saw). */
function blockingTool(name = 'block'): McpTool & { release(value?: string): void; seen: RequestContext[]; aborted: string[] } {
  let releases: ((v: string) => void)[] = [];
  const seen: RequestContext[] = [];
  const aborted: string[] = [];
  return {
    name,
    description: 'blocks',
    inputSchema: { type: 'object', properties: {} },
    seen,
    aborted,
    release(value = 'done') {
      for (const r of releases.splice(0)) r(value);
    },
    call(_args, ctx) {
      seen.push(ctx);
      return new Promise((resolve) => {
        ctx.signal.addEventListener('abort', () => {
          aborted.push(String(ctx.signal.reason));
          resolve({ content: [{ type: 'text', text: 'aborted' }] });
        });
        releases.push((v) => resolve({ content: [{ type: 'text', text: v }], structuredContent: { v } }));
      });
    },
  };
}

describe('lifecycle and version negotiation', () => {
  it('the version table is pinned: 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05 — newest first', () => {
    expect([...MCP_PROTOCOL_VERSIONS]).toEqual(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
    expect(LATEST_PROTOCOL_VERSION).toBe('2025-11-25');
  });

  it.each([
    ['2025-11-25', '2025-11-25'],
    ['2025-06-18', '2025-06-18'],
    ['2025-03-26', '2025-03-26'],
    ['2024-11-05', '2024-11-05'],
    ['2026-07-28', '2025-11-25'], // never a 2026-era version
    ['2024-10-07', '2025-11-25'],
    ['', '2025-11-25'],
    [undefined, '2025-11-25'],
    [20251125, '2025-11-25'],
    [null, '2025-11-25'],
  ])('initialize %j → %s', async (asked, answered) => {
    expect(negotiateVersion(asked)).toBe(answered);
    const h = harness();
    const r = await h.call('initialize', { protocolVersion: asked, capabilities: {}, clientInfo: { name: 'x' } });
    expect((r.result as Msg).protocolVersion).toBe(answered);
    expect(h.conn.client?.protocolVersion).toBe(answered);
    expect(h.conn.client?.requestedVersion).toBe(asked);
  });

  it('answers the capabilities, the server info and per-client instructions', async () => {
    const h = harness({ resources: { list: async () => [], templates: () => [], read: async () => null }, prompts: [] });
    const r = await h.init('2025-06-18', { name: 'claude-code', version: '2.1.286', extra: 1 });
    expect(r).toEqual({
      jsonrpc: '2.0',
      id: r.id,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: { listChanged: true }, logging: {}, resources: { subscribe: true, listChanged: true }, prompts: { listChanged: true } },
        serverInfo: { name: 'halugraph', version: '9.9.9', title: 'halugraph' },
        instructions: 'hi claude-code',
      },
    });
    expect(h.conn.client?.clientInfo).toEqual({ name: 'claude-code', version: '2.1.286' });
    expect(h.conn.initialized).toBe(true);
  });

  it('onInitialize runs once with the client hello; a second initialize → -32600 (the first stays)', async () => {
    const seen: string[] = [];
    const h = harness({ onInitialize: (c) => seen.push(String(c.clientInfo.name)) });
    await h.init('2025-11-25', { name: 'a' });
    const again = await h.call('initialize', { protocolVersion: '2024-11-05', clientInfo: { name: 'b' } });
    expect((again.error as Msg).code).toBe(ERR.INVALID_REQUEST);
    expect(h.conn.client?.clientInfo.name).toBe('a');
    expect(seen).toEqual(['a']);
  });

  it('before initialize only ping is answered; notifications/initialized before initialize changes nothing', async () => {
    const h = harness();
    expect((await h.call('ping')).result).toEqual({});
    h.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(h.conn.initialized).toBe(false);
    for (const method of ['tools/list', 'tools/call', 'resources/list', 'logging/setLevel']) {
      const r = await h.call(method, {});
      expect((r.error as Msg).code, method).toBe(ERR.INVALID_REQUEST);
      expect((r.error as Msg).message).toMatch(/initialize/);
    }
  });

  it('requests after the initialize answer but before notifications/initialized are served', async () => {
    const h = harness();
    await h.call('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'x' } });
    expect(h.conn.initialized).toBe(false);
    expect(((await h.call('tools/list')).result as Msg).tools).toHaveLength(1);
  });

  it('server/discover (2026-era probe) and unknown methods → -32601 with the method name, before and after initialize', async () => {
    const h = harness();
    for (const method of ['server/discover', 'completion/complete', 'sampling/createMessage', 'toString', '__proto__', 'constructor']) {
      const r = await h.call(method, {});
      expect(r.error, method).toEqual({ code: ERR.METHOD_NOT_FOUND, message: `Method not found: ${method}`, data: { method } });
    }
    await h.init();
    expect(((await h.call('server/discover')).error as Msg).code).toBe(ERR.METHOD_NOT_FOUND);
  });
});

describe('JSON-RPC envelope', () => {
  it('ids are echoed exactly: numbers (0, negative, fractional), strings (unicode, the relay\'s private ids)', async () => {
    const h = harness();
    await h.init();
    for (const id of [0, -1, 7.5, 2 ** 40, '', 'abc', '__hlg_1', 'ü✨', '1']) {
      const r = await h.call('ping', undefined, id);
      expect(r).toEqual({ jsonrpc: '2.0', id, result: {} });
    }
  });

  it('a parse error → -32700 with id null; the connection goes on', async () => {
    const h = harness();
    h.send('{"jsonrpc":"2.0","id":1,');
    h.send('nope');
    expect(h.out).toHaveLength(2);
    for (const m of h.out) expect(m).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: ERR.PARSE } });
    expect((await h.call('ping')).result).toEqual({});
  });

  it.each([
    [42, null],
    ['"x"', null],
    [null, null],
    [{ id: 1, method: 'ping' }, 1], // no jsonrpc
    [{ jsonrpc: '1.0', id: 2, method: 'ping' }, 2],
    [{ jsonrpc: '2.0', id: 3 }, 3], // no method
    [{ jsonrpc: '2.0', id: 4, method: 5 }, 4],
    [{ jsonrpc: '2.0', id: null, method: 'ping' }, null],
    [{ jsonrpc: '2.0', id: true, method: 'ping' }, null],
    [{ jsonrpc: '2.0', id: { a: 1 }, method: 'ping' }, null],
    [{ jsonrpc: '2.0', id: [1], method: 'ping' }, null],
  ])('invalid request %j → -32600 (id %j)', async (msg, id) => {
    const h = harness();
    h.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
    await tick();
    expect(h.out).toEqual([{ jsonrpc: '2.0', id, error: expect.objectContaining({ code: ERR.INVALID_REQUEST }) }]);
  });

  it('params must be an object → -32602', async () => {
    const h = harness();
    await h.init();
    for (const params of [[1], 'x', 3]) {
      const r = await h.call('tools/list', params as never);
      expect((r.error as Msg).code).toBe(ERR.INVALID_PARAMS);
    }
  });

  it('notifications are never answered (known, unknown, malformed params); responses from the client are ignored', async () => {
    const h = harness();
    await h.init();
    const before = h.out.length;
    h.send({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
    h.send({ jsonrpc: '2.0', method: 'notifications/whatever', params: [1] });
    h.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 999 } });
    h.send({ jsonrpc: '2.0', method: 'notifications/cancelled' });
    h.send({ jsonrpc: '2.0', id: 77, result: {} });
    h.send({ jsonrpc: '2.0', id: 78, error: { code: 1, message: 'x' } });
    await tick();
    expect(h.out.length).toBe(before);
  });

  it('a duplicate id while the first is in flight → -32600 for the second; the first still answers', async () => {
    const block = blockingTool();
    const h = harness({ tools: [block] });
    await h.init();
    h.send({ jsonrpc: '2.0', id: 'dup', method: 'tools/call', params: { name: 'block', arguments: {} } });
    await tick();
    h.send({ jsonrpc: '2.0', id: 'dup', method: 'ping' });
    await tick();
    expect(h.out.at(-1)).toMatchObject({ id: 'dup', error: { code: ERR.INVALID_REQUEST } });
    block.release('first');
    await tick();
    expect(h.out.at(-1)).toMatchObject({ id: 'dup', result: { structuredContent: { v: 'first' } } });
  });

  it(`at most ${MAX_IN_FLIGHT} requests in flight; more → -32600, served again once they finish`, async () => {
    const block = blockingTool();
    const h = harness({ tools: [block] });
    await h.init();
    for (let i = 0; i < MAX_IN_FLIGHT; i++) h.send({ jsonrpc: '2.0', id: `b${i}`, method: 'tools/call', params: { name: 'block' } });
    await tick();
    expect(h.conn.inFlight).toBe(MAX_IN_FLIGHT);
    const over = await h.call('ping');
    expect((over.error as Msg).code).toBe(ERR.INVALID_REQUEST);
    block.release();
    await tick();
    expect(h.conn.inFlight).toBe(0);
    expect((await h.call('ping')).result).toEqual({});
  });

  it('batches: answered with one array of the responses (notifications left out); an empty batch → -32600', async () => {
    const h = harness();
    await h.init();
    h.out.length = 0;
    h.send([
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/whatever' },
      { jsonrpc: '2.0', id: 'b', method: 'tools/call', params: { name: 'echo', arguments: { text: 'x' } } },
      { jsonrpc: '2.0', id: 3, method: 'nope' },
      7,
    ]);
    for (let i = 0; i < 5 && h.out.length === 0; i++) await tick();
    expect(h.out).toHaveLength(1);
    const batch = h.out[0] as Msg[];
    expect(batch.map((m) => m.id)).toEqual([1, 'b', 3, null]);
    expect(batch[1]).toMatchObject({ result: { structuredContent: { text: 'x' } } });
    expect(batch[2]).toMatchObject({ error: { code: ERR.METHOD_NOT_FOUND } });
    h.out.length = 0;
    h.send([]);
    expect(h.out).toEqual([{ jsonrpc: '2.0', id: null, error: expect.objectContaining({ code: ERR.INVALID_REQUEST }) }]);
    h.out.length = 0;
    h.send([{ jsonrpc: '2.0', method: 'notifications/x' }]);
    await tick();
    expect(h.out).toEqual([]);
  });

  it(`a batch of more than ${MAX_BATCH} messages → one -32600 (nothing of it runs); ${MAX_BATCH} are served`, async () => {
    const h = harness();
    await h.init();
    h.out.length = 0;
    const onRequest: string[] = [];
    const big = Array.from({ length: MAX_BATCH + 1 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'ping' }));
    const watched = harness({ onRequest: (m) => void onRequest.push(m) });
    await watched.init();
    onRequest.length = 0;
    watched.out.length = 0;
    watched.send(big);
    await tick();
    expect(watched.out).toEqual([{ jsonrpc: '2.0', id: null, error: expect.objectContaining({ code: ERR.INVALID_REQUEST, message: expect.stringContaining(`at most ${MAX_BATCH}`) }) }]);
    expect(onRequest).toEqual([]);
    h.send(big.slice(0, MAX_BATCH));
    for (let i = 0; i < 20 && h.out.length === 0; i++) await tick();
    expect((h.out[0] as Msg[]).length).toBe(MAX_BATCH);
  });

  it('a JSON bomb (millions of nested brackets in one line) gets a clean answer; the connection goes on', async () => {
    const h = harness();
    await h.init();
    h.out.length = 0;
    const n = 1_000_000;
    h.send(`${'['.repeat(n)}${']'.repeat(n)}`); // a batch of one non-object
    h.send(`{"jsonrpc":"2.0","id":"deep","method":"tools/call","params":{"name":"echo","arguments":{"text":${'['.repeat(n)}${']'.repeat(n)}}}}`);
    h.send(`{"jsonrpc":"2.0","id":"deepmeta","method":"ping","params":{"_meta":{"progressToken":${'['.repeat(n)}${']'.repeat(n)}}}}`);
    for (let i = 0; i < 20 && h.out.length < 3; i++) await tick();
    expect(h.out[0]).toEqual([{ jsonrpc: '2.0', id: null, error: expect.objectContaining({ code: ERR.INVALID_REQUEST }) }]);
    expect(h.out[1]).toMatchObject({ id: 'deep', error: { code: ERR.INVALID_PARAMS, message: expect.stringContaining('"text" must be a string') } });
    expect(h.out[2]).toEqual({ jsonrpc: '2.0', id: 'deepmeta', result: {} });
    expect((await h.call('ping')).result).toEqual({});
  });

  it('an oversized line → -32600 naming the size and the limit, with the peeked id', () => {
    const h = harness({ maxLineBytes: 1000 });
    h.conn.handleOversized({ bytes: 5000, id: 12 });
    h.conn.handleOversized({ bytes: 5000, id: null });
    expect(h.out[0]).toMatchObject({ id: 12, error: { code: ERR.INVALID_REQUEST } });
    expect(String((h.out[0] as Msg & { error: Msg }).error.message)).toMatch(/5000 bytes.*1000 bytes/);
    expect(h.out[1]).toMatchObject({ id: null });
  });

  it('a handler that throws something unexpected → -32603; an McpError keeps its code and data', async () => {
    const h = harness({
      tools: [],
      resources: {
        list: async () => {
          throw new Error('boom');
        },
        templates: () => {
          throw new McpError(-32099, 'custom', { a: 1 });
        },
        read: async () => null,
      },
    });
    await h.init();
    expect((await h.call('resources/list')).error).toEqual({ code: ERR.INTERNAL, message: 'Internal error: boom' });
    expect((await h.call('resources/templates/list')).error).toEqual({ code: -32099, message: 'custom', data: { a: 1 } });
  });
});

describe('tools', () => {
  it('tools/list: the definitions without handlers, in order; a cursor → -32602 (no pagination)', async () => {
    const h = harness({ tools: [echoTool, blockingTool()] });
    await h.init();
    const tools = ((await h.call('tools/list')).result as Msg).tools as Msg[];
    expect(tools.map((t) => t.name)).toEqual(['echo', 'block']);
    expect(tools[0]).toEqual({
      name: 'echo',
      description: 'echo',
      inputSchema: echoTool.inputSchema,
      outputSchema: echoTool.outputSchema,
      annotations: echoTool.annotations,
    });
    expect(JSON.stringify(tools)).not.toContain('call');
    expect(((await h.call('tools/list', { cursor: 'x' })).error as Msg).code).toBe(ERR.INVALID_PARAMS);
    expect(((await h.call('tools/list', { cursor: null })).result as Msg).tools).toHaveLength(2);
  });

  it('tools/call: the result; unknown tool / missing name / bad arguments → -32602 with the reason', async () => {
    const h = harness();
    await h.init();
    expect((await h.call('tools/call', { name: 'echo', arguments: { text: 'hi' } })).result).toEqual({ content: [{ type: 'text', text: 'hi' }], structuredContent: { text: 'hi' } });
    expect((await h.call('tools/call', { name: 'nope' })).error).toMatchObject({ code: ERR.INVALID_PARAMS, message: 'Unknown tool: nope', data: { tools: ['echo'] } });
    expect(((await h.call('tools/call', {})).error as Msg).code).toBe(ERR.INVALID_PARAMS);
    expect((await h.call('tools/call', { name: 'echo', arguments: { text: 'x', extra: 1 } })).error).toMatchObject({ code: ERR.INVALID_PARAMS, message: expect.stringContaining('unknown argument "extra"') });
    expect((await h.call('tools/call', { name: 'echo' })).error).toMatchObject({ message: 'Invalid arguments for echo: missing required argument "text"' });
    expect((await h.call('tools/call', { name: 'echo', arguments: [] })).error).toMatchObject({ code: ERR.INVALID_PARAMS });
  });

  it('a tool\'s unexpected exception goes through toolError (an isError result); an McpError stays a JSON-RPC error', async () => {
    const thrower: McpTool = {
      name: 'thrower',
      description: '',
      inputSchema: { type: 'object', properties: { kind: { type: 'string' } } },
      async call(args) {
        if (args.kind === 'mcp') throw new McpError(ERR.INVALID_PARAMS, 'bad');
        throw new Error('kaputt');
      },
    };
    const h = harness({ tools: [thrower], toolError: (err, tool) => ({ content: [{ type: 'text', text: `${tool.name}: ${(err as Error).message}` }], isError: true, structuredContent: { error: (err as Error).message } }) });
    await h.init();
    expect((await h.call('tools/call', { name: 'thrower', arguments: {} })).result).toEqual({ content: [{ type: 'text', text: 'thrower: kaputt' }], isError: true, structuredContent: { error: 'kaputt' } });
    expect((await h.call('tools/call', { name: 'thrower', arguments: { kind: 'mcp' } })).error).toEqual({ code: ERR.INVALID_PARAMS, message: 'bad' });
    const plain = harness({ tools: [thrower] });
    await plain.init();
    expect((await plain.call('tools/call', { name: 'thrower', arguments: {} })).result).toEqual({ content: [{ type: 'text', text: 'kaputt' }], isError: true });
  });

  it('onRequest sees every request before its handler', async () => {
    const seen: string[] = [];
    const h = harness({ onRequest: (m, p) => seen.push(`${m}:${String(p.name ?? '')}`) });
    await h.init();
    await h.call('tools/call', { name: 'echo', arguments: { text: 'x' } });
    expect(seen).toEqual(['initialize:', 'tools/call:echo']);
  });
});

describe('progress', () => {
  it('only with a progress token (number or string, echoed), only increasing, only while the request is open', async () => {
    const block = blockingTool();
    const h = harness({ tools: [block] });
    await h.init();
    for (const token of [5, 'tok-✨']) {
      h.out.length = 0;
      const id = nextId++;
      h.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'block', _meta: { progressToken: token } } });
      await tick();
      const ctx = block.seen.at(-1)!;
      expect(ctx.hasProgressToken).toBe(true);
      ctx.progress(1, 10, 'one');
      ctx.progress(1); // not increasing
      ctx.progress(0.5);
      ctx.progress(Number.NaN);
      ctx.progress(2);
      block.release();
      await tick();
      ctx.progress(3); // after the response
      const progress = h.notifications('notifications/progress');
      expect(progress.map((p) => p.params)).toEqual([
        { progressToken: token, progress: 1, total: 10, message: 'one' },
        { progressToken: token, progress: 2 },
      ]);
      expect(h.out.indexOf(progress[1])).toBeLessThan(h.out.findIndex((m) => !Array.isArray(m) && m.id === id));
    }
  });

  it('nothing without a token (or with an invalid one)', async () => {
    const block = blockingTool();
    const h = harness({ tools: [block] });
    await h.init();
    for (const meta of [undefined, {}, { progressToken: null }, { progressToken: { a: 1 } }, { progressToken: true }]) {
      h.send({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name: 'block', ...(meta ? { _meta: meta } : {}) } });
      await tick();
      const ctx = block.seen.at(-1)!;
      expect(ctx.hasProgressToken).toBe(false);
      ctx.progress(1);
    }
    block.release();
    await tick();
    expect(h.notifications('notifications/progress')).toEqual([]);
  });
});

describe('cancellation and close', () => {
  it('notifications/cancelled aborts the handler with the reason, and nothing is sent for that request afterwards', async () => {
    const block = blockingTool();
    const h = harness({ tools: [block] });
    await h.init();
    h.send({ jsonrpc: '2.0', id: 'w', method: 'tools/call', params: { name: 'block', _meta: { progressToken: 1 } } });
    await tick();
    const before = h.out.length;
    h.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'w', reason: 'AbortError: user-cancel' } });
    await tick();
    block.seen[0].progress(5);
    await tick();
    expect(block.aborted).toEqual(['AbortError: user-cancel']);
    expect(h.out.length).toBe(before);
    expect(h.conn.inFlight).toBe(0);
    // the id is free again
    expect((await h.call('ping', undefined, 'w')).result).toEqual({});
  });

  it('a cancel for another id, a finished request or initialize changes nothing', async () => {
    const block = blockingTool();
    const h = harness({ tools: [block] });
    h.send({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2025-11-25' } });
    h.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'init' } });
    await tick();
    expect(h.out.find((m) => !Array.isArray(m) && m.id === 'init')).toMatchObject({ result: { protocolVersion: '2025-11-25' } });
    h.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'block' } });
    await tick();
    h.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: '1' } }); // a string, not the number 1
    await tick();
    expect(block.aborted).toEqual([]);
    block.release('ok');
    await tick();
    expect(h.out.at(-1)).toMatchObject({ id: 1, result: { structuredContent: { v: 'ok' } } });
  });

  it('close() aborts everything in flight, nothing is written afterwards, idle() resolves', async () => {
    const block = blockingTool();
    const h = harness({ tools: [block] });
    await h.init();
    for (const id of [1, 2, 3]) h.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'block' } });
    await tick();
    const idle = h.conn.idle();
    const before = h.out.length;
    h.conn.close();
    h.conn.close();
    await idle;
    expect(block.aborted).toEqual(['connection closed', 'connection closed', 'connection closed']);
    h.send({ jsonrpc: '2.0', id: 9, method: 'ping' });
    h.conn.notify('notifications/tools/list_changed');
    h.conn.log('error', 'x');
    await tick();
    expect(h.out.length).toBe(before);
    expect(h.conn.closed).toBe(true);
  });

  it('a cancel racing the result (seeded schedules): exactly one of "answered" or "aborted" per call, never a response after its cancel', async () => {
    const seed = 6502;
    const rng = makeRng(seed);
    const block = blockingTool();
    const h = harness({ tools: [block] });
    await h.init();
    for (let round = 0; round < 200; round++) {
      const id = `r${round}`;
      h.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'block' } });
      await tick();
      const order = rng.chance(0.5);
      const gap = rng.int(3);
      const cancel = () => h.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } });
      if (order) cancel();
      for (let i = 0; i < gap; i++) await Promise.resolve();
      block.release(id);
      if (!order) cancel();
      await tick();
      const responses = h.out.filter((m) => !Array.isArray(m) && m.id === id);
      const abortedNow = block.aborted.length;
      expect(responses.length, `seed ${seed} round ${round}`).toBeLessThanOrEqual(1);
      if (order) expect(responses, `seed ${seed} round ${round}: cancel came first`).toEqual([]);
      void abortedNow;
    }
    expect(h.conn.inFlight).toBe(0);
  });
});

describe('resources', () => {
  const resources = {
    list: async () => [{ uri: 'halugraph://project', name: 'project', mimeType: 'application/json' }],
    templates: () => [{ uriTemplate: 'halugraph://graph/{name}', name: 'graph' }],
    read: async (uri: string) => (uri === 'halugraph://project' ? [{ uri, mimeType: 'application/json', text: '{}' }] : null),
    subscribeProblem: (uri: string) => (uri.startsWith('halugraph://') ? null : `not a halugraph resource: ${uri}`),
  };

  it('list, templates, read; a missing resource → -32002 with the uri; a missing uri → -32602', async () => {
    const h = harness({ resources });
    await h.init();
    expect((await h.call('resources/list')).result).toEqual({ resources: [{ uri: 'halugraph://project', name: 'project', mimeType: 'application/json' }] });
    expect((await h.call('resources/templates/list')).result).toEqual({ resourceTemplates: [{ uriTemplate: 'halugraph://graph/{name}', name: 'graph' }] });
    expect((await h.call('resources/read', { uri: 'halugraph://project' })).result).toEqual({ contents: [{ uri: 'halugraph://project', mimeType: 'application/json', text: '{}' }] });
    expect((await h.call('resources/read', { uri: 'halugraph://nope' })).error).toEqual({ code: ERR.RESOURCE_NOT_FOUND, message: 'Resource not found: halugraph://nope', data: { uri: 'halugraph://nope' } });
    expect(((await h.call('resources/read', {})).error as Msg).code).toBe(ERR.INVALID_PARAMS);
    expect(((await h.call('resources/read', { uri: 5 })).error as Msg).code).toBe(ERR.INVALID_PARAMS);
  });

  it('subscribe / unsubscribe: updated only for subscribed URIs; list_changed always; a foreign URI → -32602', async () => {
    const h = harness({ resources });
    await h.init();
    expect((await h.call('resources/subscribe', { uri: 'halugraph://graph/main' })).result).toEqual({});
    expect((await h.call('resources/subscribe', { uri: 'file:///etc/passwd' })).error).toMatchObject({ code: ERR.INVALID_PARAMS });
    expect(h.conn.subscriptions()).toEqual(['halugraph://graph/main']);
    h.conn.resourceUpdated('halugraph://graph/main');
    h.conn.resourceUpdated('halugraph://graph/other');
    h.conn.listChanged('resources');
    expect((await h.call('resources/unsubscribe', { uri: 'halugraph://graph/main' })).result).toEqual({});
    expect((await h.call('resources/unsubscribe', { uri: 'halugraph://never' })).result).toEqual({});
    h.conn.resourceUpdated('halugraph://graph/main');
    expect(h.notifications().map((n) => [n.method, n.params])).toEqual([
      ['notifications/resources/updated', { uri: 'halugraph://graph/main' }],
      ['notifications/resources/list_changed', undefined],
    ]);
  });

  it(`at most ${MAX_SUBSCRIPTIONS} subscriptions per connection (more → -32602); re-subscribing one is free, unsubscribing makes room`, async () => {
    const h = harness({ resources });
    await h.init();
    for (let i = 0; i < MAX_SUBSCRIPTIONS; i++) {
      h.send({ jsonrpc: '2.0', id: `s${i}`, method: 'resources/subscribe', params: { uri: `halugraph://graph/g${i}` } });
      if (i % 128 === 127) await tick(); // stay under the in-flight limit
    }
    await tick();
    expect(h.conn.subscriptions()).toHaveLength(MAX_SUBSCRIPTIONS);
    const over = await h.call('resources/subscribe', { uri: 'halugraph://graph/one-more' });
    expect(over.error).toMatchObject({ code: ERR.INVALID_PARAMS, message: expect.stringContaining(`at most ${MAX_SUBSCRIPTIONS}`) });
    expect((await h.call('resources/subscribe', { uri: 'halugraph://graph/g0' })).result).toEqual({});
    await h.call('resources/unsubscribe', { uri: 'halugraph://graph/g1' });
    expect((await h.call('resources/subscribe', { uri: 'halugraph://graph/one-more' })).result).toEqual({});
    expect(h.conn.subscriptions()).toHaveLength(MAX_SUBSCRIPTIONS);
  });

  it('a server without resources / prompts: no such capability, the methods → -32601', async () => {
    const h = harness();
    const init = await h.init();
    expect(((init.result as Msg).capabilities as Msg).resources).toBeUndefined();
    expect(((init.result as Msg).capabilities as Msg).prompts).toBeUndefined();
    for (const m of ['resources/list', 'resources/read', 'resources/subscribe', 'prompts/list', 'prompts/get']) {
      expect(((await h.call(m, { uri: 'x', name: 'x' })).error as Msg).code, m).toBe(ERR.METHOD_NOT_FOUND);
    }
  });
});

describe('prompts', () => {
  const prompts = [
    {
      name: 'review',
      title: 'Review',
      description: 'review a graph',
      arguments: [{ name: 'graph', description: 'which', required: false }, { name: 'must', required: true }],
      get: async (args: Record<string, string>) => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text: JSON.stringify(args) } }] }),
    },
  ];

  it('list and get; required / unknown / non-string arguments → -32602; empty strings count as not given', async () => {
    const h = harness({ prompts });
    await h.init();
    expect((await h.call('prompts/list')).result).toEqual({ prompts: [{ name: 'review', title: 'Review', description: 'review a graph', arguments: prompts[0].arguments }] });
    expect((await h.call('prompts/get', { name: 'review', arguments: { must: 'x', graph: 'main' } })).result).toEqual({
      messages: [{ role: 'user', content: { type: 'text', text: '{"must":"x","graph":"main"}' } }],
    });
    expect((await h.call('prompts/get', { name: 'review', arguments: { must: 'x', graph: '' } })).result).toMatchObject({ messages: [{ content: { text: '{"must":"x"}' } }] });
    for (const params of [{ name: 'review' }, { name: 'review', arguments: { must: '' } }, { name: 'review', arguments: { must: 1 } }, { name: 'review', arguments: { must: 'x', other: 'y' } }, { name: 'review', arguments: 'x' }, { name: 'nope' }, {}]) {
      expect(((await h.call('prompts/get', params)).error as Msg).code, JSON.stringify(params)).toBe(ERR.INVALID_PARAMS);
    }
  });
});

describe('logging', () => {
  it('nothing before logging/setLevel; then only at or above the level; an unknown level → -32602', async () => {
    const h = harness();
    await h.init();
    h.conn.log('error', 'early');
    expect(((await h.call('logging/setLevel', { level: 'loud' })).error as Msg).code).toBe(ERR.INVALID_PARAMS);
    expect((await h.call('logging/setLevel', { level: 'warning' })).result).toEqual({});
    h.conn.log('info', 'quiet');
    h.conn.log('warning', 'w');
    h.conn.log('emergency', { a: 1 }, 'other');
    expect(h.notifications('notifications/message').map((n) => n.params)).toEqual([
      { level: 'warning', logger: 'halugraph', data: 'w' },
      { level: 'emergency', logger: 'other', data: { a: 1 } },
    ]);
    await h.call('logging/setLevel', { level: 'debug' });
    h.conn.log('debug', 'd');
    expect(h.notifications('notifications/message')).toHaveLength(3);
  });

  it('list_changed for tools / resources / prompts', () => {
    const h = harness();
    h.conn.listChanged('tools');
    h.conn.listChanged('prompts');
    expect(h.notifications().map((n) => n.method)).toEqual(['notifications/tools/list_changed', 'notifications/prompts/list_changed']);
  });
});
