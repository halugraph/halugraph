import { ApiRequestError, createApiClient, type FetchLike } from './client';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A fetch mock that records calls and answers with the queued responses (default: 200 {}). */
function mockFetch(responses: Array<{ status?: number; body?: unknown; text?: string; statusText?: string }> = []) {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body,
    });
    const r = responses.shift() ?? { status: 200, body: {} };
    const text = r.text ?? (r.body === undefined ? '' : JSON.stringify(r.body));
    return new Response(text === '' ? null : text, {
      status: r.status ?? 200,
      statusText: r.statusText,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { calls, fetchImpl };
}

describe('api client — URLs, methods, bodies', () => {
  const cases: Array<{
    name: string;
    call: (api: ReturnType<typeof createApiClient>) => Promise<unknown>;
    method: string;
    url: string;
    body?: unknown;
  }> = [
    { name: 'getProject', call: (a) => a.getProject(), method: 'GET', url: '/api/project' },
    { name: 'getState', call: (a) => a.getState(), method: 'GET', url: '/api/state' },
    { name: 'getAll', call: (a) => a.getAll(), method: 'GET', url: '/api/all' },
    { name: 'listGraphs', call: (a) => a.listGraphs(), method: 'GET', url: '/api/graphs' },
    { name: 'listNodes', call: (a) => a.listNodes(), method: 'GET', url: '/api/nodes' },
    { name: 'getGraph', call: (a) => a.getGraph('synth/voice'), method: 'GET', url: '/api/graph?name=synth%2Fvoice' },
    {
      name: 'putGraph',
      call: (a) => a.putGraph('main', { text: 'nodes: []' }),
      method: 'PUT',
      url: '/api/graph?name=main',
      body: { text: 'nodes: []' },
    },
    { name: 'deleteGraph', call: (a) => a.deleteGraph('old'), method: 'DELETE', url: '/api/graph?name=old' },
    { name: 'getNode', call: (a) => a.getNode('audio/dac'), method: 'GET', url: '/api/node?name=audio%2Fdac' },
    {
      name: 'putNode',
      call: (a) => a.putNode('x', { text: 'function: f' }),
      method: 'PUT',
      url: '/api/node?name=x',
      body: { text: 'function: f' },
    },
    { name: 'deleteNode', call: (a) => a.deleteNode('x'), method: 'DELETE', url: '/api/node?name=x' },
    {
      name: 'save',
      call: (a) => a.save({ message: 'hi', deleted: { graphs: ['a'] } }),
      method: 'POST',
      url: '/api/save',
      body: { message: 'hi', deleted: { graphs: ['a'] } },
    },
    { name: 'history default', call: (a) => a.history(), method: 'GET', url: '/api/history' },
    { name: 'history limit', call: (a) => a.history(10), method: 'GET', url: '/api/history?limit=10' },
    { name: 'validate all', call: (a) => a.validate(), method: 'GET', url: '/api/validate' },
    { name: 'validate graph', call: (a) => a.validate('main'), method: 'GET', url: '/api/validate?graph=main' },
    { name: 'resolved', call: (a) => a.resolved('main'), method: 'GET', url: '/api/resolved?name=main' },
    {
      name: 'resolved compile',
      call: (a) => a.resolved('main', '20260928-120000'),
      method: 'GET',
      url: '/api/resolved?name=main&compile=20260928-120000',
    },
    { name: 'compile', call: (a) => a.compile({ graph: 'main' }), method: 'POST', url: '/api/compile', body: { graph: 'main' } },
    { name: 'compile default', call: (a) => a.compile(), method: 'POST', url: '/api/compile', body: {} },
    { name: 'listCompiles', call: (a) => a.listCompiles(), method: 'GET', url: '/api/compiles' },
    { name: 'cancelCompile', call: (a) => a.cancelCompile('c1'), method: 'POST', url: '/api/compile/cancel', body: { id: 'c1' } },
    { name: 'deleteCompile', call: (a) => a.deleteCompile('20260928-120000 a/b'), method: 'DELETE', url: '/api/compiles/20260928-120000%20a%2Fb' },
    { name: 'compileStart', call: (a) => a.compileStart('c1'), method: 'POST', url: '/api/compile/start', body: { id: 'c1' } },
    {
      name: 'compileProgress',
      call: (a) => a.compileProgress({ id: 'c1', text: 'half', progress: 0.5 }),
      method: 'POST',
      url: '/api/compile/progress',
      body: { id: 'c1', text: 'half', progress: 0.5 },
    },
    {
      name: 'compileDone',
      call: (a) => a.compileDone({ id: 'c1', status: 'failed', summary: 'x' }),
      method: 'POST',
      url: '/api/compile/done',
      body: { id: 'c1', status: 'failed', summary: 'x' },
    },
    { name: 'agentHello', call: (a) => a.agentHello({ name: 'claude' }), method: 'POST', url: '/api/agent/hello', body: { name: 'claude' } },
    { name: 'agentWait', call: (a) => a.agentWait({ timeout: 5 }), method: 'POST', url: '/api/agent/wait', body: { timeout: 5 } },
    { name: 'agentEvents', call: (a) => a.agentEvents(), method: 'GET', url: '/api/agent/events' },
    {
      name: 'agentMessage',
      call: (a) => a.agentMessage({ text: 'make it pink', context: { graph: 'main', nodes: ['a'] } }),
      method: 'POST',
      url: '/api/agent/message',
      body: { text: 'make it pink', context: { graph: 'main', nodes: ['a'] } },
    },
    {
      name: 'agentNotify',
      call: (a) => a.agentNotify({ message: 'm', level: 'success' }),
      method: 'POST',
      url: '/api/agent/notify',
      body: { message: 'm', level: 'success' },
    },
    {
      name: 'agentStatus',
      call: (a) => a.agentStatus({ key: 'k', text: 't' }),
      method: 'POST',
      url: '/api/agent/status',
      body: { key: 'k', text: 't' },
    },
    { name: 'clearAgentStatus', call: (a) => a.clearAgentStatus('my key/x'), method: 'DELETE', url: '/api/agent/status/my%20key%2Fx' },
    { name: 'agentLog', call: (a) => a.agentLog({ text: 'l' }), method: 'POST', url: '/api/agent/log', body: { text: 'l' } },
    { name: 'getDiagnostics', call: (a) => a.getDiagnostics(), method: 'GET', url: '/api/diagnostics' },
    {
      name: 'postDiagnostics',
      call: (a) => a.postDiagnostics({ diagnostics: [{ message: 'bad' }] }),
      method: 'POST',
      url: '/api/diagnostics',
      body: { diagnostics: [{ message: 'bad' }] },
    },
    { name: 'clearDiagnostics', call: (a) => a.clearDiagnostics(), method: 'DELETE', url: '/api/diagnostics' },
    {
      name: 'clearDiagnostics compile',
      call: (a) => a.clearDiagnostics('c 1'),
      method: 'DELETE',
      url: '/api/diagnostics?compileId=c%201',
    },
    { name: 'dismissDiagnostic', call: (a) => a.dismissDiagnostic('agent:1'), method: 'DELETE', url: '/api/diagnostics/agent%3A1' },
    {
      name: 'createDialog',
      call: (a) => a.createDialog({ title: 't', markdown: 'm', actions: ['A'] }),
      method: 'POST',
      url: '/api/dialogs',
      body: { title: 't', markdown: 'm', actions: ['A'] },
    },
    { name: 'getDialog', call: (a) => a.getDialog('d1'), method: 'GET', url: '/api/dialogs/d1' },
    { name: 'getDialog wait', call: (a) => a.getDialog('d1', 30), method: 'GET', url: '/api/dialogs/d1?wait=30' },
    { name: 'cancelDialog', call: (a) => a.cancelDialog('d1'), method: 'DELETE', url: '/api/dialogs/d1' },
    {
      name: 'answerDialog',
      call: (a) => a.answerDialog('d1', { action: 'Yes', text: 'ok' }),
      method: 'POST',
      url: '/api/dialogs/d1/answer',
      body: { action: 'Yes', text: 'ok' },
    },
    { name: 'shutdown', call: (a) => a.shutdown(), method: 'POST', url: '/api/shutdown', body: {} },
  ];

  it.each(cases)('$name → $method $url', async ({ call, method, url, body }) => {
    const { calls, fetchImpl } = mockFetch();
    const api = createApiClient({ fetch: fetchImpl });
    await call(api);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe(method);
    expect(calls[0].url).toBe(url);
    if (body !== undefined) expect(calls[0].body).toEqual(body);
    if (method === 'GET') {
      expect(calls[0].headers['content-type']).toBeUndefined();
      expect(calls[0].body).toBeUndefined();
    } else {
      expect(calls[0].headers['content-type']).toBe('application/json');
    }
    expect(calls[0].headers['accept']).toBe('application/json');
  });

  it('covers every endpoint of the contract (one case per client method)', () => {
    const api = createApiClient({ fetch: mockFetch().fetchImpl });
    const methods = Object.keys(api).filter((k) => typeof (api as unknown as Record<string, unknown>)[k] === 'function');
    const covered = new Set(cases.map((c) => c.name.split(' ')[0]));
    for (const m of methods) expect(covered, `client method ${m} has no test case`).toContain(m);
  });
});

describe('api client — encoding & base url', () => {
  it('encodes unicode and spaces in names', async () => {
    const { calls, fetchImpl } = mockFetch();
    const api = createApiClient({ fetch: fetchImpl });
    await api.getGraph('my folder/Grüße ✨');
    expect(calls[0].url).toBe('/api/graph?name=my%20folder%2FGr%C3%BC%C3%9Fe%20%E2%9C%A8');
  });

  it('prefixes a base url and strips its trailing slash', async () => {
    const { calls, fetchImpl } = mockFetch();
    const api = createApiClient({ fetch: fetchImpl, baseUrl: 'http://127.0.0.1:4747/' });
    await api.getProject();
    expect(calls[0].url).toBe('http://127.0.0.1:4747/api/project');
  });

  it('adds the agent header only when asked to', async () => {
    const { calls, fetchImpl } = mockFetch([{ body: {} }, { body: {} }]);
    await createApiClient({ fetch: fetchImpl }).getProject();
    await createApiClient({ fetch: fetchImpl, agent: true }).getProject();
    expect(calls[0].headers['x-vibegraph-client']).toBeUndefined();
    expect(calls[1].headers['x-vibegraph-client']).toBe('agent');
  });
});

describe('api client — responses', () => {
  it('returns the parsed JSON body', async () => {
    const { fetchImpl } = mockFetch([{ body: { commits: [{ sha: 'a', short: 'a', message: 'm', author: 'x', date: 'd' }] } }]);
    const res = await createApiClient({ fetch: fetchImpl }).history();
    expect(res.commits[0].sha).toBe('a');
  });

  it('resolves undefined for empty (204) bodies', async () => {
    const { fetchImpl } = mockFetch([{ status: 204 }]);
    await expect(createApiClient({ fetch: fetchImpl }).deleteGraph('x')).resolves.toBeUndefined();
  });

  it('throws ApiRequestError carrying status and ApiError body', async () => {
    const { fetchImpl } = mockFetch([{ status: 400, body: { error: 'invalid name', hint: 'use letters' } }]);
    const err = await createApiClient({ fetch: fetchImpl })
      .getGraph('../x')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiRequestError);
    const e = err as ApiRequestError;
    expect(e.status).toBe(400);
    expect(e.body).toEqual({ error: 'invalid name', hint: 'use letters' });
    expect(e.message).toBe('invalid name');
    expect(e.hint).toBe('use letters');
  });

  it('builds an ApiError when the error body is not JSON', async () => {
    const { fetchImpl } = mockFetch([{ status: 502, text: '<html>Bad gateway</html>', statusText: 'Bad Gateway' }]);
    const e = (await createApiClient({ fetch: fetchImpl })
      .getAll()
      .catch((x: unknown) => x)) as ApiRequestError;
    expect(e).toBeInstanceOf(ApiRequestError);
    expect(e.status).toBe(502);
    expect(e.body.error).toMatch(/502/);
  });

  it('builds an ApiError when the JSON error body has no error field', async () => {
    const { fetchImpl } = mockFetch([{ status: 409, body: { nope: true } }]);
    const e = (await createApiClient({ fetch: fetchImpl })
      .answerDialog('d', { action: 'OK' })
      .catch((x: unknown) => x)) as ApiRequestError;
    expect(e.status).toBe(409);
    expect(e.body.error).toMatch(/409/);
  });

  it('throws ApiRequestError with status 0 on network failure', async () => {
    const fetchImpl: FetchLike = async () => {
      throw new TypeError('Failed to fetch');
    };
    const e = (await createApiClient({ fetch: fetchImpl })
      .getAll()
      .catch((x: unknown) => x)) as ApiRequestError;
    expect(e).toBeInstanceOf(ApiRequestError);
    expect(e.status).toBe(0);
    expect(e.message).toMatch(/Failed to fetch/);
    expect(e.hint).toMatch(/vibegraph/);
  });

  it('throws ApiRequestError when the connection drops while reading the body', async () => {
    const fetchImpl: FetchLike = async () => {
      const res = new Response('{"partial": ');
      Object.defineProperty(res, 'text', { value: () => Promise.reject(new TypeError('network error')) });
      return res;
    };
    const e = (await createApiClient({ fetch: fetchImpl })
      .getAll()
      .catch((x: unknown) => x)) as ApiRequestError;
    expect(e).toBeInstanceOf(ApiRequestError);
    expect(e.status).toBe(0);
    expect(e.message).toMatch(/network error/);
  });

  it('aborting while the body is being read reports an aborted ApiRequestError', async () => {
    const fetchImpl: FetchLike = async () => {
      const res = new Response('{}');
      Object.defineProperty(res, 'text', { value: () => Promise.reject(new DOMException('aborted', 'AbortError')) });
      return res;
    };
    const e = (await createApiClient({ fetch: fetchImpl })
      .agentWait({})
      .catch((x: unknown) => x)) as ApiRequestError;
    expect(e).toBeInstanceOf(ApiRequestError);
    expect(e.aborted).toBe(true);
  });

  it('throws on a 200 response with malformed JSON', async () => {
    const { fetchImpl } = mockFetch([{ status: 200, text: '{nope' }]);
    await expect(createApiClient({ fetch: fetchImpl }).getAll()).rejects.toBeInstanceOf(ApiRequestError);
  });

  it('propagates aborts via the signal option', async () => {
    const fetchImpl: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    const ctrl = new AbortController();
    const p = createApiClient({ fetch: fetchImpl }).agentWait({ timeout: 100 }, { signal: ctrl.signal });
    ctrl.abort();
    const e = (await p.catch((x: unknown) => x)) as ApiRequestError;
    expect(e).toBeInstanceOf(ApiRequestError);
    expect(e.aborted).toBe(true);
  });

  it('handles concurrent requests independently', async () => {
    const { fetchImpl } = mockFetch([{ body: { graphs: [] } }, { status: 500, body: { error: 'boom' } }, { body: { nodes: [] } }]);
    const api = createApiClient({ fetch: fetchImpl });
    const results = await Promise.allSettled([api.listGraphs(), api.getAll(), api.listNodes()]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
  });
});
