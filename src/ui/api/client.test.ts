import { ApiRequestError, createApiClient, uploadContentType, type FetchLike } from './client';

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
    { name: 'listAtto', call: (a) => a.listAtto(), method: 'GET', url: '/api/atto' },
    { name: 'getAttoFile', call: (a) => a.getAttoFile('audio/ä b'), method: 'GET', url: '/api/atto/file?name=audio%2F%C3%A4%20b' },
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
    { name: 'undoGraphChanges', call: (a) => a.undoGraphChanges(['g1']), method: 'POST', url: '/api/graph-changes/undo', body: { ids: ['g1'] } },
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
      // (agent compiles) a generated message carries its origin (spec §5.4): passed through untouched
      name: 'agentMessage (origin)',
      call: (a) => a.agentMessage({ text: 'Please fix these problems', context: { graph: 'main' }, origin: 'problems' }),
      method: 'POST',
      url: '/api/agent/message',
      body: { text: 'Please fix these problems', context: { graph: 'main' }, origin: 'problems' },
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
    { name: 'taskStart', call: (a) => a.taskStart({ title: 't', kind: 'workflow' }), method: 'POST', url: '/api/agent/tasks', body: { title: 't', kind: 'workflow' } },
    { name: 'taskUpdate', call: (a) => a.taskUpdate('task-1 a/b', { text: 'x', progress: 0.5 }), method: 'POST', url: '/api/agent/tasks/task-1%20a%2Fb', body: { text: 'x', progress: 0.5 } },
    { name: 'taskShow', call: (a) => a.taskShow('task-1'), method: 'GET', url: '/api/agent/tasks/task-1' },
    { name: 'listTasks', call: (a) => a.listTasks(), method: 'GET', url: '/api/agent/tasks' },
    { name: 'cancelTask', call: (a) => a.cancelTask('task-1 a/b'), method: 'POST', url: '/api/agent/tasks/task-1%20a%2Fb/cancel', body: {} },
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
    // *(tracked prompts, spec §6.7)* the stored conversation
    { name: 'getConversation', call: (a) => a.getConversation(), method: 'GET', url: '/api/conversation' },
    { name: 'setConversation', call: (a) => a.setConversation({ store: true }), method: 'POST', url: '/api/conversation', body: { store: true } },
    { name: 'deleteConversation', call: (a) => a.deleteConversation({ id: 'log-1' }), method: 'POST', url: '/api/conversation/delete', body: { id: 'log-1' } },
    { name: 'shutdown', call: (a) => a.shutdown(), method: 'POST', url: '/api/shutdown', body: {} },
    // *(installers, spec §14.2)* the dependency report; `refresh` asks the server to check again
    { name: 'dependencies', call: (a) => a.dependencies(), method: 'GET', url: '/api/dependencies' },
    { name: 'dependencies refresh', call: (a) => a.dependencies(true), method: 'GET', url: '/api/dependencies?refresh=1' },
    { name: 'dependencies no refresh', call: (a) => a.dependencies(false), method: 'GET', url: '/api/dependencies' },
    { name: 'listAssets', call: (a) => a.listAssets(), method: 'GET', url: '/api/assets' },
    { name: 'cleanupAssets', call: (a) => a.cleanupAssets(), method: 'POST', url: '/api/assets/cleanup', body: {} },
    {
      name: 'cleanupAssets files',
      call: (a) => a.cleanupAssets({ files: ['assets/0123456789abcdef-a.png'] }),
      method: 'POST',
      url: '/api/assets/cleanup',
      body: { files: ['assets/0123456789abcdef-a.png'] },
    },
    // ---- terminals & agent launcher (M5, spec §11)
    { name: 'listTerminals', call: (a) => a.listTerminals(), method: 'GET', url: '/api/terminals' },
    {
      name: 'createTerminal',
      call: (a) => a.createTerminal({ cols: 120, rows: 30, shell: 'bash' }),
      method: 'POST',
      url: '/api/terminals',
      body: { cols: 120, rows: 30, shell: 'bash' },
    },
    { name: 'deleteTerminal', call: (a) => a.deleteTerminal('t 1/x'), method: 'DELETE', url: '/api/terminals/t%201%2Fx' },
    { name: 'agentsAvailable', call: (a) => a.agentsAvailable(), method: 'GET', url: '/api/agents/available' },
    // *(M7, zip; spec §11.6)* Hide this note (hosted servers only; a local one answers 404)
    { name: 'agentFilesDismiss', call: (a) => a.agentFilesDismiss(), method: 'POST', url: '/api/agents/agent-files/dismiss', body: {} },
    { name: 'setAutoStart', call: (a) => a.setAutoStart({ allowed: false }), method: 'POST', url: '/api/agents/auto-start', body: { allowed: false } },
    {
      name: 'launchAgent',
      call: (a) => a.launchAgent({ agent: 'codex', cols: 80, rows: 24 }),
      method: 'POST',
      url: '/api/agents/launch',
      body: { agent: 'codex', cols: 80, rows: 24 },
    },
    // *(halugraph AI, spec §13.17)* OpenCode with halugraph AI: `ai` goes along as given
    {
      name: 'launchAgent halugraph AI',
      call: (a) => a.launchAgent({ agent: 'opencode', ai: 'halugraph', cols: 80, rows: 24 }),
      method: 'POST',
      url: '/api/agents/launch',
      body: { agent: 'opencode', ai: 'halugraph', cols: 80, rows: 24 },
    },
    // ---- push, pull (M7, spec §13.8)
    { name: 'gitRemote', call: (a) => a.gitRemote(), method: 'GET', url: '/api/git/remote' },
    {
      name: 'setGitRemote',
      call: (a) => a.setGitRemote({ url: 'git@github.com:you/x.git' }),
      method: 'POST',
      url: '/api/git/remote',
      body: { url: 'git@github.com:you/x.git' },
    },
    { name: 'gitPush', call: (a) => a.gitPush(), method: 'POST', url: '/api/git/push', body: {} },
    { name: 'gitPush asNewBranch', call: (a) => a.gitPush({ asNewBranch: true }), method: 'POST', url: '/api/git/push', body: { asNewBranch: true } },
    { name: 'gitPull', call: (a) => a.gitPull(), method: 'POST', url: '/api/git/pull', body: {} },
    { name: 'gitOperation', call: (a) => a.gitOperation('op 1/x'), method: 'GET', url: '/api/git/operations/op%201%2Fx' },
  ];
  /** Methods with their own describe block (raw-bytes upload, URL builder). */
  const SEPARATELY_TESTED = ['uploadAsset', 'assetFileUrl'];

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
    for (const m of SEPARATELY_TESTED) covered.add(m);
    for (const m of methods) expect(covered, `client method ${m} has no test case`).toContain(m);
  });
});

describe('api client — terminal token (M5, spec §11)', () => {
  const terminalCalls: Array<[string, (a: ReturnType<typeof createApiClient>) => Promise<unknown>]> = [
    ['listTerminals', (a) => a.listTerminals()],
    ['createTerminal', (a) => a.createTerminal({ cols: 80, rows: 24 })],
    ['deleteTerminal', (a) => a.deleteTerminal('t1')],
    ['agentsAvailable', (a) => a.agentsAvailable()],
    ['agentFilesDismiss', (a) => a.agentFilesDismiss()],
    ['setAutoStart', (a) => a.setAutoStart({ allowed: true })],
    ['launchAgent', (a) => a.launchAgent({ agent: 'claude', cols: 80, rows: 24 })],
  ];

  it.each(terminalCalls)('%s sends the token header from the terminalToken option', async (_name, call) => {
    const { calls, fetchImpl } = mockFetch();
    await call(createApiClient({ fetch: fetchImpl, terminalToken: () => 'tok-123' }));
    expect(calls[0].headers['x-halugraph-terminal-token']).toBe('tok-123');
  });

  it.each(terminalCalls)('%s sends no token header when there is no token', async (_name, call) => {
    const { calls, fetchImpl } = mockFetch();
    await call(createApiClient({ fetch: fetchImpl, terminalToken: () => null }));
    expect(calls[0].headers['x-halugraph-terminal-token']).toBeUndefined();
  });

  it('never sends the token on other routes', async () => {
    const { calls, fetchImpl } = mockFetch([{ body: {} }, { body: {} }, { body: {} }]);
    const api = createApiClient({ fetch: fetchImpl, terminalToken: () => 'tok' });
    await api.getProject();
    await api.save({});
    await api.compile();
    for (const c of calls) expect(c.headers['x-halugraph-terminal-token']).toBeUndefined();
  });

  it('reads the token for every request (a reload may rotate it)', async () => {
    const { calls, fetchImpl } = mockFetch([{ body: {} }, { body: {} }]);
    let token = 'first';
    const api = createApiClient({ fetch: fetchImpl, terminalToken: () => token });
    await api.listTerminals();
    token = 'second';
    await api.listTerminals();
    expect(calls.map((c) => c.headers['x-halugraph-terminal-token'])).toEqual(['first', 'second']);
  });

  it('defaults to the page meta tag', async () => {
    const meta = document.createElement('meta');
    meta.name = 'halugraph-terminal-token';
    meta.content = 'from-meta';
    document.head.appendChild(meta);
    try {
      const { calls, fetchImpl } = mockFetch();
      await createApiClient({ fetch: fetchImpl }).listTerminals();
      expect(calls[0].headers['x-halugraph-terminal-token']).toBe('from-meta');
    } finally {
      meta.remove();
    }
  });

  // A restarted server has a new token while the page (kept open, reconnected) still carries the old one:
  // every terminal request answered 403 until the user reloaded (Restart on an ended tab, the launcher).
  it.each(terminalCalls)('%s: a 403 with a stale token reads the token again and retries once', async (_name, call) => {
    const { calls, fetchImpl } = mockFetch([{ status: 403, body: { error: 'invalid terminal token' } }, { body: {} }]);
    let token = 'old';
    const refresh = vi.fn(async () => (token = 'new'));
    await call(createApiClient({ fetch: fetchImpl, terminalToken: () => token, refreshTerminalToken: refresh }));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(calls.map((c) => c.headers['x-halugraph-terminal-token'])).toEqual(['old', 'new']);
    expect(calls[1].method).toBe(calls[0].method);
    expect(calls[1].body).toEqual(calls[0].body);
  });

  it('the 403 surfaces when the token did not change, the refresh fails or finds none, or the retry is refused too', async () => {
    const forbidden = { status: 403, body: { error: 'invalid terminal token' } };
    for (const refresh of [async () => 'same', async () => null, async () => Promise.reject(new Error('offline'))]) {
      const { calls, fetchImpl } = mockFetch([forbidden, { body: {} }]);
      const api = createApiClient({ fetch: fetchImpl, terminalToken: () => 'same', refreshTerminalToken: refresh });
      await expect(api.listTerminals()).rejects.toMatchObject({ status: 403 });
      expect(calls).toHaveLength(1);
    }
    const { calls, fetchImpl } = mockFetch([forbidden, forbidden, { body: {} }]);
    let token = 'a';
    const api = createApiClient({ fetch: fetchImpl, terminalToken: () => token, refreshTerminalToken: async () => (token += 'x') });
    await expect(api.createTerminal({ cols: 80, rows: 24 })).rejects.toMatchObject({ status: 403 });
    expect(calls).toHaveLength(2); // one retry only
  });

  it('other errors and other routes never refresh the token', async () => {
    const refresh = vi.fn(async () => 'new');
    const { fetchImpl } = mockFetch([{ status: 404, body: { error: 'no such terminal' } }, { status: 403, body: { error: 'forbidden' } }]);
    const api = createApiClient({ fetch: fetchImpl, terminalToken: () => 'old', refreshTerminalToken: refresh });
    await expect(api.deleteTerminal('t1')).rejects.toMatchObject({ status: 404 });
    await expect(api.getProject()).rejects.toMatchObject({ status: 403 });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("by default the fresh token comes from the server's page and replaces the page's meta tag", async () => {
    const meta = document.createElement('meta');
    meta.name = 'halugraph-terminal-token';
    meta.content = 'stale-token';
    document.head.appendChild(meta);
    try {
      const { calls, fetchImpl } = mockFetch([
        { status: 403, body: { error: 'invalid terminal token' } },
        { text: '<!doctype html><html><head><meta name="halugraph-terminal-token" content="fresh-token"><title>halugraph</title></head><body></body></html>' },
        { body: { terminals: [] } },
      ]);
      await createApiClient({ fetch: fetchImpl, baseUrl: 'http://127.0.0.1:4747' }).listTerminals();
      expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['GET http://127.0.0.1:4747/api/terminals', 'GET http://127.0.0.1:4747/', 'GET http://127.0.0.1:4747/api/terminals']);
      expect(calls[2].headers['x-halugraph-terminal-token']).toBe('fresh-token');
      expect(document.querySelectorAll('meta[name="halugraph-terminal-token"]')).toHaveLength(1);
      expect(document.querySelector('meta[name="halugraph-terminal-token"]')!.getAttribute('content')).toBe('fresh-token');
    } finally {
      document.querySelectorAll('meta[name="halugraph-terminal-token"]').forEach((m) => m.remove());
    }
  });

  it('surfaces 503 (terminals unavailable) and 409 (agent missing) with the hint', async () => {
    const { fetchImpl } = mockFetch([
      { status: 503, body: { error: 'terminals are unavailable', hint: '--no-terminal was given' } },
      { status: 409, body: { error: 'codex is not installed', hint: 'npm i -g @openai/codex@latest' } },
    ]);
    const api = createApiClient({ fetch: fetchImpl });
    await expect(api.createTerminal({ cols: 80, rows: 24 })).rejects.toMatchObject({ status: 503, hint: '--no-terminal was given' });
    await expect(api.launchAgent({ agent: 'codex', cols: 80, rows: 24 })).rejects.toMatchObject({ status: 409, hint: 'npm i -g @openai/codex@latest' });
  });
});

describe('api client — encoding & base url', () => {
  it('a refused save keeps what changed on disk (ApiError.stale), and drops a malformed one', async () => {
    const stale = { graphs: ['main'], hlg: ['name'] };
    const refuse = (body: unknown) => createApiClient({ fetch: async () => new Response(JSON.stringify(body), { status: 409 }) }).save({});
    await expect(refuse({ error: 'changed on disk', code: 'stale', stale })).rejects.toMatchObject({ status: 409, code: 'stale', body: { stale } });
    const err = (await refuse({ error: 'changed on disk', code: 'stale', stale: 'main' }).catch((e: unknown) => e)) as ApiRequestError;
    expect(err.body).toEqual({ error: 'changed on disk', code: 'stale' });
  });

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
    expect(calls[0].headers['x-halugraph-client']).toBeUndefined();
    expect(calls[1].headers['x-halugraph-client']).toBe('agent');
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
    expect(e.hint).toMatch(/halugraph/);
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

describe('api client — assets (M3)', () => {
  const info = { file: 'assets/0123456789abcdef-kick.wav', size: 3, mime: 'audio/wav', sha256: 'ab'.repeat(32), existed: false };

  /** A fetch mock that keeps the raw body (uploads send a Blob, not JSON). */
  function rawFetch(response: { status?: number; body?: unknown } = { body: info }) {
    const calls: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = [];
    const fetchImpl: FetchLike = async (input, init) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
      calls.push({ url: String(input), method: init?.method ?? 'GET', headers, body: init?.body });
      return new Response(JSON.stringify(response.body ?? {}), { status: response.status ?? 200 });
    };
    return { calls, fetchImpl };
  }

  it('PUTs the raw bytes with the name in the query and answers the asset facts', async () => {
    const { calls, fetchImpl } = rawFetch();
    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' });
    const res = await createApiClient({ fetch: fetchImpl }).uploadAsset(blob, 'kick drum ✨.wav');
    expect(res).toEqual(info);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('PUT');
    expect(calls[0].url).toBe('/api/assets?name=kick%20drum%20%E2%9C%A8.wav');
    expect(calls[0].body).toBe(blob);
    expect(calls[0].headers['content-type']).toBe('audio/wav');
    expect(calls[0].headers['accept']).toBe('application/json');
  });

  it.each([
    ['', 'application/octet-stream'],
    ['text/plain', 'application/octet-stream'],
    ['text/plain;charset=utf-8', 'application/octet-stream'],
    ['TEXT/PLAIN', 'application/octet-stream'],
    ['multipart/form-data', 'application/octet-stream'],
    ['application/x-www-form-urlencoded', 'application/octet-stream'],
    ['image/png', 'image/png'],
    ['image/svg+xml', 'image/svg+xml'],
    ['text/csv', 'text/csv'],
    ['application/vnd.ms-excel', 'application/vnd.ms-excel'],
    ['garbage', 'application/octet-stream'],
    ['a/b\nX-Evil: 1', 'application/octet-stream'],
  ])('content type for a blob of type %j → %s (never CORS-safelisted)', async (type, expected) => {
    const { calls, fetchImpl } = rawFetch();
    await createApiClient({ fetch: fetchImpl }).uploadAsset(new Blob(['x'], { type: 'text/plain' }).slice(0, 1, type), 'x');
    expect(calls[0].headers['content-type']).toBe(expected);
  });

  it('uploadContentType is exported for the rule', () => {
    expect(uploadContentType('text/plain')).toBe('application/octet-stream');
    expect(uploadContentType('audio/webm;codecs=opus')).toBe('audio/webm;codecs=opus');
  });

  it('throws ApiRequestError with the server error (413 too big)', async () => {
    const { fetchImpl } = rawFetch({ status: 413, body: { error: 'file too large (60 MB > 50 MB)', hint: 'start with --max-attachment-mb' } });
    const e = (await createApiClient({ fetch: fetchImpl })
      .uploadAsset(new Blob(['x']), 'big.bin')
      .catch((x: unknown) => x)) as ApiRequestError;
    expect(e).toBeInstanceOf(ApiRequestError);
    expect(e.status).toBe(413);
    expect(e.hint).toMatch(/max-attachment-mb/);
  });

  it('network failures become status 0 errors', async () => {
    const fetchImpl: FetchLike = async () => {
      throw new TypeError('Failed to fetch');
    };
    const e = (await createApiClient({ fetch: fetchImpl })
      .uploadAsset(new Blob(['x']), 'a.png')
      .catch((x: unknown) => x)) as ApiRequestError;
    expect(e.status).toBe(0);
  });

  it('assetFileUrl maps a project path to the serving URL (encoded, base prefixed)', () => {
    const a = createApiClient({ fetch: rawFetch().fetchImpl });
    expect(a.assetFileUrl('assets/0123456789abcdef-kick.wav')).toBe('/api/assets/0123456789abcdef-kick.wav');
    expect(a.assetFileUrl('assets/0123456789abcdef-grüße #1?.png')).toBe('/api/assets/0123456789abcdef-gr%C3%BC%C3%9Fe%20%231%3F.png');
    expect(a.assetFileUrl('0123456789abcdef-x.png')).toBe('/api/assets/0123456789abcdef-x.png');
    const b = createApiClient({ fetch: rawFetch().fetchImpl, baseUrl: 'http://127.0.0.1:1/' });
    expect(b.assetFileUrl('assets/x.png')).toBe('http://127.0.0.1:1/api/assets/x.png');
  });

  describe('upload progress (XMLHttpRequest)', () => {
    class FakeXhr {
      static last: FakeXhr | null = null;
      method = '';
      url = '';
      headers: Record<string, string> = {};
      body: unknown;
      status = 0;
      statusText = '';
      responseText = '';
      upload: { onprogress: ((e: { loaded: number; total: number; lengthComputable: boolean }) => void) | null } = { onprogress: null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      aborted = false;
      constructor() {
        FakeXhr.last = this;
      }
      open(method: string, url: string) {
        this.method = method;
        this.url = url;
      }
      setRequestHeader(k: string, v: string) {
        this.headers[k.toLowerCase()] = v;
      }
      send(body: unknown) {
        this.body = body;
      }
      abort() {
        this.aborted = true;
        this.onabort?.();
      }
      respond(status: number, body: unknown) {
        this.status = status;
        this.responseText = JSON.stringify(body);
        this.onload?.();
      }
    }

    it('reports progress and resolves with the response', async () => {
      const seen: [number, number][] = [];
      const client = createApiClient({ fetch: rawFetch().fetchImpl, xhr: () => new FakeXhr() as unknown as XMLHttpRequest });
      const blob = new Blob(['hello'], { type: 'image/png' });
      const p = client.uploadAsset(blob, 'a b.png', { onProgress: (loaded, total) => seen.push([loaded, total]) });
      const x = FakeXhr.last!;
      expect(x.method).toBe('PUT');
      expect(x.url).toBe('/api/assets?name=a%20b.png');
      expect(x.headers['content-type']).toBe('image/png');
      expect(x.headers['accept']).toBe('application/json');
      expect(x.body).toBe(blob);
      x.upload.onprogress?.({ loaded: 2, total: 5, lengthComputable: true });
      x.upload.onprogress?.({ loaded: 5, total: 5, lengthComputable: true });
      x.respond(200, info);
      await expect(p).resolves.toEqual(info);
      expect(seen).toEqual([
        [2, 5],
        [5, 5],
      ]);
    });

    it('uses the blob size when the progress event has no total', async () => {
      const seen: [number, number][] = [];
      const client = createApiClient({ fetch: rawFetch().fetchImpl, xhr: () => new FakeXhr() as unknown as XMLHttpRequest });
      const p = client.uploadAsset(new Blob(['hello']), 'a', { onProgress: (l, t) => seen.push([l, t]) });
      FakeXhr.last!.upload.onprogress?.({ loaded: 3, total: 0, lengthComputable: false });
      FakeXhr.last!.respond(200, info);
      await p;
      expect(seen).toEqual([[3, 5]]);
    });

    it('HTTP errors, network errors and aborts become ApiRequestErrors', async () => {
      const client = createApiClient({ fetch: rawFetch().fetchImpl, xhr: () => new FakeXhr() as unknown as XMLHttpRequest });
      const p1 = client.uploadAsset(new Blob(['x']), 'a', { onProgress: () => {} });
      FakeXhr.last!.respond(415, { error: 'unsupported content type' });
      const e1 = (await p1.catch((x: unknown) => x)) as ApiRequestError;
      expect(e1).toBeInstanceOf(ApiRequestError);
      expect(e1.status).toBe(415);
      expect(e1.message).toBe('unsupported content type');

      const p2 = client.uploadAsset(new Blob(['x']), 'a', { onProgress: () => {} });
      FakeXhr.last!.onerror?.();
      const e2 = (await p2.catch((x: unknown) => x)) as ApiRequestError;
      expect(e2.status).toBe(0);
      expect(e2.hint).toMatch(/halugraph/);

      const ctrl = new AbortController();
      const p3 = client.uploadAsset(new Blob(['x']), 'a', { onProgress: () => {}, signal: ctrl.signal });
      const x3 = FakeXhr.last!;
      ctrl.abort();
      const e3 = (await p3.catch((x: unknown) => x)) as ApiRequestError;
      expect(x3.aborted).toBe(true);
      expect(e3.aborted).toBe(true);

      const p4 = client.uploadAsset(new Blob(['x']), 'a', { onProgress: () => {} });
      FakeXhr.last!.status = 200;
      FakeXhr.last!.responseText = '{nope';
      FakeXhr.last!.onload?.();
      await expect(p4).rejects.toBeInstanceOf(ApiRequestError);
    });

    it('an already aborted signal never sends', async () => {
      const client = createApiClient({ fetch: rawFetch().fetchImpl, xhr: () => new FakeXhr() as unknown as XMLHttpRequest });
      FakeXhr.last = null;
      const ctrl = new AbortController();
      ctrl.abort();
      const e = (await client.uploadAsset(new Blob(['x']), 'a', { onProgress: () => {}, signal: ctrl.signal }).catch((x: unknown) => x)) as ApiRequestError;
      expect(e.aborted).toBe(true);
      expect(FakeXhr.last === null || (FakeXhr.last as FakeXhr).body === undefined).toBe(true);
    });

    it('without onProgress it uses fetch (no XHR)', async () => {
      const { calls, fetchImpl } = rawFetch();
      FakeXhr.last = null;
      const client = createApiClient({ fetch: fetchImpl, xhr: () => new FakeXhr() as unknown as XMLHttpRequest });
      await client.uploadAsset(new Blob(['x']), 'a');
      expect(calls).toHaveLength(1);
      expect(FakeXhr.last).toBeNull();
    });
  });
});

describe('api client — cloud mode (M7, spec §13.6)', () => {
  it('keeps the machine-readable code of an error (GitErrorCode)', async () => {
    const { fetchImpl } = mockFetch([{ status: 409, body: { error: 'no remote', hint: 'add one', code: 'no-remote' } }]);
    const e = (await createApiClient({ fetch: fetchImpl })
      .gitPush()
      .catch((x: unknown) => x)) as ApiRequestError;
    expect(e.body).toEqual({ error: 'no remote', hint: 'add one', code: 'no-remote' });
    expect(e.code).toBe('no-remote');
  });

  it('ignores a code that is not a string', async () => {
    const { fetchImpl } = mockFetch([{ status: 409, body: { error: 'x', code: 42 } }]);
    const e = (await createApiClient({ fetch: fetchImpl })
      .gitPush()
      .catch((x: unknown) => x)) as ApiRequestError;
    expect(e.body).toEqual({ error: 'x' });
    expect(e.code).toBeUndefined();
  });

  it('a 401 from any request calls onUnauthorized (signed out) and still throws', async () => {
    const onUnauthorized = vi.fn();
    const { fetchImpl } = mockFetch([{ status: 401, body: { error: 'signed out', hint: 'sign in again' } }, { status: 403, body: { error: 'no' } }]);
    const api = createApiClient({ fetch: fetchImpl, onUnauthorized });
    const e = (await api.getAll().catch((x: unknown) => x)) as ApiRequestError;
    expect(e.status).toBe(401);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    await api.getState().catch(() => undefined);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('a 401 on an upload through XMLHttpRequest calls onUnauthorized too', async () => {
    const onUnauthorized = vi.fn();
    const xhr = {
      status: 401,
      statusText: 'Unauthorized',
      responseText: JSON.stringify({ error: 'signed out' }),
      upload: {} as { onprogress?: unknown },
      open: vi.fn(),
      setRequestHeader: vi.fn(),
      abort: vi.fn(),
      send() {
        queueMicrotask(() => (this as unknown as { onload: () => void }).onload());
      },
    };
    const api = createApiClient({ fetch: mockFetch().fetchImpl, xhr: () => xhr as unknown as XMLHttpRequest, onUnauthorized });
    const e = (await api.uploadAsset(new Blob(['x']), 'a.png', { onProgress: () => {} }).catch((x: unknown) => x)) as ApiRequestError;
    expect(e.status).toBe(401);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('(finding 16) the app client: a 401 from the project (the workspace relays it) ends the session only when GET /_/api/me agrees', async () => {
    const { api: appApi } = await import('./client');
    const { resetCloudSessionForTests, setSessionProbeForTests, useCloudSession } = await import('../cloud/session');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ error: 'signed out' }), { status: 401 }));
    try {
      resetCloudSessionForTests();
      const probe = vi.fn(async () => 200);
      setSessionProbeForTests(probe);
      const e = (await appApi.getProject().catch((x: unknown) => x)) as ApiRequestError;
      expect(e.status).toBe(401);
      await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
      await Promise.resolve();
      expect(useCloudSession.getState().ended).toBeNull(); // the gateway says the session is fine: a workspace error
      setSessionProbeForTests(async () => 401);
      await appApi.getProject().catch(() => undefined);
      await vi.waitFor(() => expect(useCloudSession.getState().ended).toBe('signed-out'));
    } finally {
      fetchSpy.mockRestore();
      resetCloudSessionForTests();
    }
  });

  it('a throwing onUnauthorized never hides the error', async () => {
    const { fetchImpl } = mockFetch([{ status: 401, body: { error: 'signed out' } }]);
    const api = createApiClient({
      fetch: fetchImpl,
      onUnauthorized: () => {
        throw new Error('boom');
      },
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const e = (await api.getAll().catch((x: unknown) => x)) as ApiRequestError;
    expect(e.status).toBe(401);
    err.mockRestore();
  });

  it('in hosted mode a network failure says the workspace connection was lost', async () => {
    const fetchImpl: FetchLike = async () => {
      throw new TypeError('Failed to fetch');
    };
    const local = (await createApiClient({ fetch: fetchImpl }).getAll().catch((x: unknown) => x)) as ApiRequestError;
    expect(local.hint).toBe('Is halugraph still running? Start it again with: halugraph <project folder>');
    const hosted = (await createApiClient({ fetch: fetchImpl, hosted: () => true })
      .getAll()
      .catch((x: unknown) => x)) as ApiRequestError;
    expect(hosted.hint).toBe('Lost the connection to your workspace — reload the page');
    expect(hosted.status).toBe(0);
  });

  it('defaults its base to the page base path (appBase) — and so do asset URLs', async () => {
    const { calls, fetchImpl } = mockFetch();
    // jsdom serves the page at "/": the base is '' — the cloud path is covered through baseUrl below
    await createApiClient({ fetch: fetchImpl }).getProject();
    expect(calls[0].url).toBe('/api/project');
    const cloud = createApiClient({ fetch: fetchImpl, baseUrl: '/skmp/my-synth' });
    await cloud.gitRemote();
    expect(calls[1].url).toBe('/skmp/my-synth/api/git/remote');
    expect(cloud.assetFileUrl('assets/a b.png')).toBe('/skmp/my-synth/api/assets/a%20b.png');
  });

  it("the terminal token refresh reads the page under the base (the gateway's project page)", async () => {
    const { calls, fetchImpl } = mockFetch([
      { status: 403, body: { error: 'bad token' } },
      { status: 200, text: '<html><head><meta name="halugraph-terminal-token" content="fresh-token"></head></html>' },
      { status: 200, body: { terminals: [] } },
    ]);
    const api = createApiClient({ fetch: fetchImpl, baseUrl: '/u/p/' });
    await api.listTerminals();
    expect(calls.map((c) => c.url)).toEqual(['/u/p/api/terminals', '/u/p/', '/u/p/api/terminals']);
    expect(calls[2].headers['x-halugraph-terminal-token']).toBe('fresh-token');
    document.head.querySelectorAll('meta[name="halugraph-terminal-token"]').forEach((m) => m.remove());
  });
});
