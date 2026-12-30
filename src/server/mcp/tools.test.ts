/**
 * The tool layer's pure parts and its definitions (spec §6.5 "Tools"): results, errors, the blocking
 * helper, argument mapping like the client's, attachment paths — and that every tool an MCP instruction
 * text names exists and accepts the arguments the text shows. Behaviour against a real project is in
 * integration.test.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { GRAPH_EDIT_OPS } from '../../shared/graphEdit';
import { compilePaths, type CompileManager } from '../compiles';
import { AgentBridge, type NewAgentEvent } from '../bridge';
import { createAgentOps } from '../http';
import type { ProjectStore } from '../store';
import { CLIENT, answerInstructions, cancelInstructions, compileInstructions, compileRequestedInstructions, helloInstructions, messageInstructions, mcpServerInstructions, taskInstructions, taskShowInstructions, taskStartedInstructions } from '../instructions';
import { StoreError } from '../paths';
import { checkArguments } from './schema';
import { CONNECTION_CLOSED, type RequestContext } from './protocol';
import { PROGRESS_INTERVAL_MS, agentNameFor, attachmentPath, awaitWaiter, blockMs, diagnosticFromArgs, errorResult, halugraphTools, mcpHint, okResult, toolErrorResult, UNUSED_WAIT_MS, type McpServices } from './tools';

/** The tools as definitions (no services needed to list them). */
const tools = halugraphTools({} as McpServices, { waitCapSeconds: () => 50, greeted: () => undefined, clientInfo: () => undefined, isOpen: () => true });

function ctxWith(signal: AbortSignal = new AbortController().signal): RequestContext & { progressed: number[]; drops: (() => void)[] } {
  const progressed: number[] = [];
  const drops: (() => void)[] = [];
  return { signal, hasProgressToken: true, meta: {}, progressed, drops, progress: (p) => void progressed.push(p), onDropped: (cb) => void drops.push(cb) };
}

describe('results', () => {
  it('okResult: the object as structuredContent and as compact JSON text, after other content', () => {
    expect(okResult({ a: 1, b: 'ü' })).toEqual({ content: [{ type: 'text', text: '{"a":1,"b":"ü"}' }], structuredContent: { a: 1, b: 'ü' } });
    const img = okResult({ x: 1 }, [{ type: 'image', data: 'AA==', mimeType: 'image/png' }]);
    expect(img.content.map((c) => c.type)).toEqual(['image', 'text']);
  });

  it('a structured result that happens to have a "content" list is still wrapped (results are recognised by brand, not shape)', async () => {
    const t = halugraphTools(
      { info: () => ({ content: [{ type: 'text', text: 'not a result' }], root: '/r' }) } as unknown as McpServices,
      { waitCapSeconds: () => 50, greeted: () => undefined, clientInfo: () => undefined, isOpen: () => true },
    ).find((x) => x.name === 'project_info')!;
    const r = await t.call({}, ctxWith());
    expect(r.structuredContent).toEqual({ content: [{ type: 'text', text: 'not a result' }], root: '/r' });
    expect(JSON.parse((r.content[0] as { text: string }).text)).toEqual(r.structuredContent);
  });

  it('errorResult / toolErrorResult: StoreErrors keep their status and hint; other exceptions are internal errors (logged)', () => {
    expect(errorResult('bad', 'do x', 400)).toEqual({ content: [{ type: 'text', text: '{"error":"bad","hint":"do x","status":400}' }], structuredContent: { error: 'bad', hint: 'do x', status: 400 }, isError: true });
    expect(toolErrorResult(new StoreError(409, 'busy', 'wait'))).toMatchObject({ isError: true, structuredContent: { error: 'busy', hint: 'wait', status: 409 } });
    const logged: unknown[] = [];
    const r = toolErrorResult(new TypeError('x is undefined'), (_m, e) => void logged.push(e));
    expect(r).toMatchObject({ isError: true, structuredContent: { error: 'internal error: x is undefined', hint: expect.stringContaining('halugraph bug') } });
    expect(logged).toHaveLength(1);
  });
});

describe('error hints in the MCP dialect (an MCP agent must never be sent to the command-line client)', () => {
  it.each([
    ['Run tools/cmd/halugraph-client wait for the next event.', 'Call wait_for_event for the next event.'],
    ['The user cancelled it: stop working on compile 20260101-000000 and run tools/cmd/halugraph-client wait for the next event.', 'The user cancelled it: stop working on compile 20260101-000000 and call wait_for_event for the next event.'],
    ['Call wait for the next event.', 'Call wait_for_event for the next event.'],
    ['List compiles with "compile list".', 'List compiles with list_compiles.'],
    ['The dialog id comes from the ask / dialog response (dialogId).', 'The dialog id comes from the ask_user / show_dialog result (dialogId).'],
    ['For a compile: go on and finish it with compile done. Otherwise end your turn.', 'For a compile: go on and finish it with compile_done. Otherwise end your turn.'],
    ['Finish it with compile done for 20260101-000000 (failed when it cannot be built).', 'Finish it with compile_done for 20260101-000000 (failed when it cannot be built).'],
    ['Existing graphs: main, synth/voice', 'Existing graphs: main, synth/voice'],
  ])('%j → %j', (cli, mcp) => {
    expect(toolErrorResult(new StoreError(409, 'x', cli)).structuredContent!.hint).toBe(mcp);
    expect(mcpHint(cli)).toBe(mcp);
  });

  it('guard: every hint the shared services (compiles, bridge, store, paths) write with a client command reads in MCP terms', () => {
    const literals: string[] = [];
    for (const file of ['../compiles.ts', '../bridge.ts', '../store.ts', '../paths.ts']) {
      const src = fs.readFileSync(path.join(__dirname, file), 'utf8');
      for (const m of src.matchAll(/StoreError\([^;]*?,\s*(['`])((?:\\.|(?!\1)[^\\])*)\1\s*\)/g)) literals.push(m[2]);
    }
    expect(literals.length).toBeGreaterThan(20);
    const withClient = literals.filter((l) => l.includes(CLIENT) || /\bCall wait for\b|"compile list"/.test(l));
    expect(withClient.length).toBeGreaterThan(2);
    for (const hint of withClient) expect(mcpHint(hint), hint).not.toContain(CLIENT);
  });

  it('any other hint that still names the client gets the way to its tool appended', () => {
    const hint = mcpHint('Run tools/cmd/halugraph-client graphs to see them.');
    expect(hint).toContain('tools/doc/halugraph-mcp.md');
    expect(hint).toMatch(/matching halugraph tool/);
  });
});

describe('get_attachment: a file that vanished after the index listed it', () => {
  it('is described ("changed while it was read"), not reported as a halugraph bug', async () => {
    const logged: unknown[] = [];
    const info = { file: 'assets/0123456789abcdef-pic.png', name: 'pic.png', mime: 'image/png', size: 10 };
    const services = {
      root: '/nowhere',
      store: { assets: { open: async () => ({ abs: '/nowhere/assets/0123456789abcdef-pic.png', info }) } },
      logError: (_m: string, e: unknown) => void logged.push(e),
    } as unknown as McpServices;
    const t = halugraphTools(services, { waitCapSeconds: () => 50, greeted: () => undefined, clientInfo: () => undefined, isOpen: () => true }).find((x) => x.name === 'get_attachment')!;
    const r = await t.call({ file: info.file }, ctxWith());
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ file: info.file, shown: false, reason: expect.stringContaining('changed') });
    expect(logged).toEqual([]);
  });
});

describe('blocking helpers', () => {
  it.each([
    [undefined, 50, 50_000],
    [10, 50, 10_000],
    [0, 50, 0],
    [-5, 50, 0],
    [100_000, 50, 50_000],
    [0.25, 50, 250],
    [Number.NaN, 540, 540_000],
    ['5', 540, 540_000],
  ])('blockMs(%j, cap %d) → %d ms', (timeout, cap, ms) => {
    expect(blockMs(timeout, cap)).toBe(ms);
  });

  it('awaitWaiter: the value; progress while it blocks; cleared afterwards', async () => {
    const b = new AgentBridge();
    try {
      const ctx = ctxWith();
      const waiter = b.wait(5000);
      const got = awaitWaiter(ctx, waiter, { totalMs: 5000, intervalMs: 10, message: 'm', isOpen: () => true });
      await new Promise((r) => setTimeout(r, 60));
      b.enqueue({ type: 'message', text: 'x', instructions: 'i' });
      expect(await got).toMatchObject({ type: 'message', text: 'x' });
      const n = ctx.progressed.length;
      expect(n).toBeGreaterThan(0);
      await new Promise((r) => setTimeout(r, 40));
      expect(ctx.progressed.length).toBe(n);
    } finally {
      b.dispose();
    }
  });

  it('awaitWaiter: an abort withdraws the waiter (a closed connection is no activity) and resolves null', async () => {
    const b = new AgentBridge({ presenceWindowMs: 1 });
    try {
      const ac = new AbortController();
      const ctx = ctxWith(ac.signal);
      const got = awaitWaiter(ctx, b.wait(5000), { totalMs: 5000, intervalMs: 1000, message: 'm', isOpen: () => true });
      await new Promise((r) => setTimeout(r, 10));
      ac.abort(CONNECTION_CLOSED);
      expect(await got).toBeNull();
      expect(b.waiting).toBe(0);
      expect(b.presence().connected).toBe(false);
      b.enqueue({ type: 'message', text: 'later', instructions: 'i' });
      expect(b.pendingEvents).toBe(1);
    } finally {
      b.dispose();
    }
  });

  it('awaitWaiter: a value resolved into an aborted call goes to `undelivered`', async () => {
    const b = new AgentBridge();
    try {
      const ac = new AbortController();
      const undelivered: unknown[] = [];
      const got = awaitWaiter(ctxWith(ac.signal), b.wait(5000), { totalMs: 5000, intervalMs: 1000, message: 'm', undelivered: (v) => void undelivered.push(v), isOpen: () => true });
      b.enqueue({ type: 'message', text: 'raced', instructions: 'i' }); // resolves the waiter …
      ac.abort('user-cancel'); // … and the call is cancelled before its callback ran
      expect(await got).toBeNull();
      expect(undelivered).toEqual([expect.objectContaining({ text: 'raced' })]);
    } finally {
      b.dispose();
    }
  });

  it('awaitWaiter: `superseded` withdraws the waiter (a newer call took over) and resolves null; progress stops', async () => {
    const b = new AgentBridge();
    try {
      const ctx = ctxWith();
      const superseded = new AbortController();
      const got = awaitWaiter(ctx, b.wait(5000), { totalMs: 5000, intervalMs: 5, message: 'm', isOpen: () => true, superseded: superseded.signal });
      await new Promise((r) => setTimeout(r, 30));
      superseded.abort();
      expect(await got).toBeNull();
      expect(b.waiting).toBe(0);
      const n = ctx.progressed.length;
      await new Promise((r) => setTimeout(r, 30));
      expect(ctx.progressed.length).toBe(n);
      b.enqueue({ type: 'message', text: 'for the newer call', instructions: 'i' });
      expect(b.pendingEvents).toBe(1);
    } finally {
      b.dispose();
    }
  });

  it('awaitWaiter: a value resolved into a superseded call goes to `undelivered`; a supersede after the value arrived changes nothing', async () => {
    const b = new AgentBridge();
    try {
      const superseded = new AbortController();
      const undelivered: unknown[] = [];
      const opts = { totalMs: 5000, intervalMs: 1000, message: 'm', undelivered: (v: unknown) => void undelivered.push(v), isOpen: () => true };
      const got = awaitWaiter(ctxWith(), b.wait(5000), { ...opts, superseded: superseded.signal });
      b.enqueue({ type: 'message', text: 'held', instructions: 'i' }); // resolves the waiter …
      superseded.abort(); // … and a newer call supersedes this one before its callback ran
      expect(await got).toBeNull();
      expect(undelivered).toEqual([expect.objectContaining({ text: 'held' })]);

      const late = new AbortController();
      const kept = awaitWaiter(ctxWith(), b.wait(5000), { ...opts, superseded: late.signal });
      b.enqueue({ type: 'message', text: 'kept', instructions: 'i' });
      expect(await kept).toMatchObject({ text: 'kept' });
      late.abort(); // the call already has its value: nothing to withdraw
      expect(undelivered).toHaveLength(1);

      const already = new AbortController();
      already.abort();
      expect(await awaitWaiter(ctxWith(), b.wait(5000), { ...opts, superseded: already.signal })).toBeNull();
      expect(b.waiting).toBe(0);
    } finally {
      b.dispose();
    }
  });

  it('awaitWaiter: an already aborted call never blocks', async () => {
    const b = new AgentBridge();
    try {
      const ac = new AbortController();
      ac.abort();
      expect(await awaitWaiter(ctxWith(ac.signal), b.wait(5000), { totalMs: 5000, intervalMs: 1000, message: 'm', isOpen: () => true })).toBeNull();
      expect(b.waiting).toBe(0);
    } finally {
      b.dispose();
    }
  });
});

describe('argument mapping (like the client)', () => {
  it('report_error → DiagnosticInput: snake_case → camelCase, #N → index, side only with a port', () => {
    expect(diagnosticFromArgs({ message: 'm' })).toEqual({ message: 'm' });
    expect(diagnosticFromArgs({ message: 'm', severity: 'warning', code: 'c', graph: 'g', node: 'n', node_type: 't', file: 'f', line: 3, compile_id: 'id', side: 'output' })).toEqual({
      message: 'm',
      severity: 'warning',
      code: 'c',
      graph: 'g',
      node: 'n',
      nodeType: 't',
      file: 'f',
      line: 3,
      compileId: 'id',
    });
    expect(diagnosticFromArgs({ message: 'm', port: 'content' }).port).toEqual({ side: 'input', name: 'content' });
    expect(diagnosticFromArgs({ message: 'm', port: '#12', side: 'output' }).port).toEqual({ side: 'output', index: 12 });
    expect(diagnosticFromArgs({ message: 'm', port: '#x' }).port).toEqual({ side: 'input', name: '#x' });
  });

  it.each([
    ['assets/3cc0cd5b86f24ceb-tap-the-bell.sketch.png', 'assets/3cc0cd5b86f24ceb-tap-the-bell.sketch.png'],
    ['3cc0cd5b86f24ceb-tap-the-bell.sketch.png', 'assets/3cc0cd5b86f24ceb-tap-the-bell.sketch.png'],
    ['assets/0123456789abcdef-ünïcode.png', 'assets/0123456789abcdef-ünïcode.png'],
    ['../assets/0123456789abcdef-x.png', null],
    ['assets/../0123456789abcdef-x.png', null],
    ['/etc/passwd', null],
    ['assets\\0123456789abcdef-x.png', null],
    ['assets/0123456789abcdef-x .png', null],
    ['assets/0123456789abcdef-%2e%2e.png', null],
    ['assets/0123456789ABCDEF-x.png', null],
    ['assets/0123456789abcdef-', null],
    ['', null],
  ])('attachmentPath(%j) → %j (never touches the disk)', (file, expected) => {
    expect(attachmentPath(file)).toBe(expected);
  });

  it.each([
    [{ name: 'claude-code' }, 'Claude Code'],
    [{ name: 'CLAUDE-CODE', title: 'Claude Code (beta)' }, 'Claude Code'],
    [{ name: 'codex-mcp-client', title: 'Codex' }, 'Codex'],
    // *(OpenCode)* OpenCode sends no title: without this row the panel would say "opencode"
    [{ name: 'opencode', version: '1.18.34' }, 'OpenCode'],
    [{ name: 'OpenCode' }, 'OpenCode'],
    [{ name: ' OPENCODE ' }, 'OpenCode'],
    [{ name: 'opencode', title: 'Something else' }, 'OpenCode'], // a known client's name wins over a title
    [{ name: 'opencode-ai' }, 'opencode-ai'], // the exact name only
    [{ name: 'constructor' }, 'constructor'], // untrusted names never reach a prototype member
    [{ name: '__proto__' }, '__proto__'],
    [{ name: 'toString', title: 'T' }, 'T'],
    [{ name: 'my-agent' }, 'my-agent'],
    [{ name: 'my-agent', title: ' My Agent ✨ ' }, 'My Agent ✨'],
    [{ name: 'my-agent', title: '  ' }, 'my-agent'],
    [{ name: '  ' }, undefined],
    [{}, undefined],
    [undefined, undefined],
  ])('agentNameFor(%j) → %j (known clients by name, else the title, else the name)', (info, friendly) => {
    expect(agentNameFor(info)).toBe(friendly);
  });

  it('(OpenCode) progress goes out at most every 30 s: OpenCode restarts its per-call timeout (60 s by default) on each progress', () => {
    expect(PROGRESS_INTERVAL_MS).toBeLessThanOrEqual(30_000);
    expect(PROGRESS_INTERVAL_MS).toBeGreaterThan(0);
  });
});

describe('the tool definitions', () => {
  it('names are snake_case and unique; titles, descriptions < 1 KB, strict input schemas, object output schemas', () => {
    const names = tools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const t of tools) {
      expect(t.name).toMatch(/^[a-z]+(_[a-z]+)*$/);
      expect(t.title).toBeTruthy();
      expect(Buffer.byteLength(t.description)).toBeLessThan(1024);
      expect(t.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
      expect(t.outputSchema).toMatchObject({ type: 'object' });
      expect(t.annotations).toMatchObject({ title: t.title, destructiveHint: false, openWorldHint: false });
      for (const key of t.inputSchema.required ?? []) expect(t.inputSchema.properties[key], `${t.name}.${key}`).toBeDefined();
    }
  });

  it('every tool an MCP instruction text names exists and accepts the arguments shown', () => {
    const ID = '20260928-181500';
    const project = { root: '/r', hlg: { name: 'P' }, version: '1', url: 'http://x/', previewBaseUrl: 'http://y/preview/', socket: null, pid: 1 } as never;
    const task = { id: 'task-0a1b2c3d', title: 'Reverb', state: 'running' as const };
    const texts = [
      compileInstructions({ compileId: ID, graph: 'g', paths: compilePaths(ID), diagnostics: [], previewUrl: '/p/', previous: ID }, { dialect: 'mcp', attachments: { reference: 1, embed: 1 } }),
      messageInstructions({ text: 't' }, { dialect: 'mcp' }),
      messageInstructions({ text: 't' }, { dialect: 'mcp', manualKnowsRequests: false }),
      messageInstructions({ text: 't' }, { dialect: 'mcp', hasGraphGuide: false, manualKnowsGraphs: false, maps: true }),
      compileRequestedInstructions({ compileId: ID, graph: 'g', replaced: [ID] }, { dialect: 'mcp' }),
      answerInstructions({ dialogId: 'd', title: 't', action: 'a' }, { dialect: 'mcp' }),
      cancelInstructions(ID, { dialect: 'mcp' }),
      helloInstructions({ project, pendingEvents: 1, openDialogs: 1, dialect: 'mcp' }),
      mcpServerInstructions({ projectName: 'P' }),
      // *(background tasks)*
      compileInstructions({ compileId: ID, graph: 'g', paths: compilePaths(ID), diagnostics: [], previewUrl: '/p/' }, { dialect: 'mcp', tasks: true }),
      messageInstructions({ text: 't' }, { dialect: 'mcp', tasks: true }),
      helloInstructions({ project, pendingEvents: 0, openTasks: [task], dialect: 'mcp' }),
      taskStartedInstructions(task, { dialect: 'mcp' }),
      ...(['blocked', 'done', 'failed', 'cancelled'] as const).map((state) => taskInstructions({ ...task, state }, { dialect: 'mcp' })),
      taskShowInstructions(task, { dialect: 'mcp' }),
      taskShowInstructions({ ...task, compileId: ID }, { dialect: 'mcp', compile: { graph: 'g', text: { fields: { compileId: ID, graph: 'g', paths: compilePaths(ID), diagnostics: [], previewUrl: '/p/' }, ctx: {} } } }),
    ].join('\n');
    const byName = new Map(tools.map((t) => [t.name, t]));
    const calls = [...texts.matchAll(/\b([a-z]+(?:_[a-z]+)*) (\{"[^{}\n]*\})/g)];
    expect(calls.length).toBeGreaterThan(10);
    for (const [, name, json] of calls) {
      const tool = byName.get(name);
      expect(tool, `${name} named in a text`).toBeDefined();
      const args = JSON.parse(json.replace('[…]', '[]')) as Record<string, unknown>;
      // placeholders like "<why>" are strings where the schema wants strings: the shape must fit
      expect(checkArguments(tool!.inputSchema, args), `${name} ${json}`).toBeNull();
    }
    for (const bare of ['wait_for_event', 'list_events', 'validate', 'hello', 'notify', 'ask_user', 'show_dialog', 'compile_done', 'list_compiles', 'compile_request', 'task_start', 'task_update', 'task_show']) expect(byName.has(bare), bare).toBe(true);
  });
});

describe('(M7) project_info in a hosted workspace (spec §13.7 Preview access)', () => {
  const hostedInfo = {
    root: '/home/ada/projects/my-synth',
    hlg: { name: 'Synth ✨' },
    version: '1',
    url: 'http://127.0.0.1:41233/',
    previewBaseUrl: 'https://abcdefghijklmnop.hlgpv.example/preview/',
    socket: null,
    pid: 1,
    hosted: { publicUrl: 'https://halugraph.example/ada/my-synth/', login: 'ada', project: 'my-synth', localPreviewBaseUrl: 'http://127.0.0.1:41234/preview/' },
  };

  it('the description names hosted.localPreviewBaseUrl as the preview address the agent can open', () => {
    const t = tools.find((x) => x.name === 'project_info')!;
    expect(t.description).toContain('(in a hosted workspace, hosted.localPreviewBaseUrl is the preview address you can open)');
    expect(t.description).toMatch(/^The project: its folder, name, main graph, the UI and preview URLs, the halugraph version/);
    expect(Buffer.byteLength(t.description)).toBeLessThan(1024);
  });

  it('returns ProjectInfo as the project server publishes it: the public previewBaseUrl and hosted.localPreviewBaseUrl', async () => {
    const t = halugraphTools({ info: () => hostedInfo } as unknown as McpServices, { waitCapSeconds: () => 50, greeted: () => undefined, clientInfo: () => undefined, isOpen: () => true }).find((x) => x.name === 'project_info')!;
    const r = await t.call({}, ctxWith());
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toEqual(hostedInfo);
    expect((r.structuredContent as typeof hostedInfo).hosted.localPreviewBaseUrl).toBe('http://127.0.0.1:41234/preview/');
  });
});

// ---------------------------------------------------------------------------
// *(compile updates, spec §6.4)* the log tool: during a compile a line is an update under it
// ---------------------------------------------------------------------------

describe('compile updates (spec §6.4): log and wait_for_event', () => {
  const X = '20261002-101500';
  const compileEvent: NewAgentEvent = { type: 'compile', compileId: X, graph: 'main', paths: compilePaths(X), diagnostics: [], previewUrl: `/preview/${X}/`, instructions: 'compile it' };
  const session = { waitCapSeconds: () => 50, greeted: () => undefined, clientInfo: () => undefined, isOpen: () => true };
  function bound(): { bridge: AgentBridge; wait: (typeof tools)[number]; log: (typeof tools)[number]; compile: { state: string } } {
    const bridge = new AgentBridge();
    bridges.push(bridge);
    // X's record: an undelivered compile event goes back only while it is queued (http.ts requeueUndelivered)
    const compile = { id: X, state: 'queued' };
    const compiles = { get: (id: string) => (id === X ? compile : undefined) } as unknown as CompileManager;
    const ops = createAgentOps({ root: '/nowhere', store: {} as ProjectStore, compiles, bridge, info: () => { throw new Error('not used'); } });
    const t = halugraphTools({ bridge, compiles, ops } as unknown as McpServices, session);
    return { bridge, wait: t.find((x) => x.name === 'wait_for_event')!, log: t.find((x) => x.name === 'log')!, compile };
  }
  const bridges: AgentBridge[] = [];
  afterEach(() => {
    for (const b of bridges.splice(0)) b.dispose();
  });
  const tagOf = async (log: (typeof tools)[number], text = 'Read main: 4 nodes; reviewing it next'): Promise<unknown> => {
    const r = await log.call({ text }, ctxWith());
    expect(r.isError).toBeFalsy();
    return (r.structuredContent as { entry: { compileId?: string } }).entry.compileId;
  };

  it('the description says what a line is during a compile, plain and under 1 KB, never naming the client', () => {
    const t = tools.find((x) => x.name === 'log')!;
    expect(t.description).toBe(
      'Adds a line to the Agent timeline in the halugraph UI. During a compile (from its compile event until compile_done, a cancel or your next wait_for_event) it is an update the artist sees under that compile: one plain-words line per step — what you did, what comes next.',
    );
    expect(Buffer.byteLength(t.description)).toBeLessThan(1024);
    expect(t.description).not.toContain(CLIENT);
    // the agent cannot name the compile itself: the input is exactly {text, level?}
    expect(Object.keys(t.inputSchema.properties).sort()).toEqual(['level', 'text']);
    expect(checkArguments(t.inputSchema, { text: 'x', compileId: X })).not.toBeNull();
  });

  it('a timeout or shutdown result dropped on its way out is never put back (AgentOps.requeueUndelivered): the next wait does not end at once', async () => {
    const { bridge, wait } = bound();
    const ctx = ctxWith();
    expect((await wait.call({ timeout_s: 0 }, ctx)).structuredContent).toMatchObject({ type: 'timeout' });
    expect(ctx.drops).toHaveLength(1);
    ctx.drops[0]();
    expect(bridge.peek()).toEqual([]);
    expect(bridge.pendingEvents).toBe(0);
    bridge.shutdown();
    const late = ctxWith();
    expect((await wait.call({ timeout_s: 1 }, late)).structuredContent).toMatchObject({ type: 'shutdown' });
    expect(late.drops).toHaveLength(1);
    late.drops[0]();
    expect(bridge.peek()).toEqual([]);
    expect(bridge.pendingEvents).toBe(0);
  });

  it('wait_for_event hands over the compile → log lines carry it; a result dropped on its way out goes back and unties them; the next wait_for_event ties them again', async () => {
    const { bridge, wait, log } = bound();
    bridge.enqueue(compileEvent);
    const ctx = ctxWith();
    const got = await wait.call({ timeout_s: 1 }, ctx);
    expect(got.structuredContent).toMatchObject({ type: 'compile', compileId: X });
    expect(await tagOf(log)).toBe(X);
    expect(ctx.drops).toHaveLength(1);
    ctx.drops[0](); // the result could not be sent: the agent never got the event
    expect(bridge.peek().map((e) => e.type)).toEqual(['compile']);
    expect(await tagOf(log)).toBeUndefined();
    const again = await wait.call({ timeout_s: 1 }, ctxWith());
    expect(again.structuredContent).toMatchObject({ type: 'compile', compileId: X });
    expect(await tagOf(log)).toBe(X);
    expect((await wait.call({ timeout_s: 0 }, ctxWith())).structuredContent).toMatchObject({ type: 'timeout' });
    expect(await tagOf(log)).toBeUndefined();
  });

  it('a call superseded at the moment the compile event resolved into it: the event reaches the newer call, which ties the lines', async () => {
    const { bridge, wait, log } = bound();
    const older = wait.call({ timeout_s: 50 }, ctxWith());
    expect(bridge.waiting).toBe(1);
    bridge.enqueue(compileEvent); // resolves the older call's waiter …
    const newer = wait.call({ timeout_s: 50 }, ctxWith()); // … and the newer call supersedes it before its callback ran
    expect((await older).structuredContent).toMatchObject({ type: 'timeout' });
    expect((await newer).structuredContent).toMatchObject({ type: 'compile', compileId: X });
    expect(bridge.peek()).toEqual([]);
    expect(await tagOf(log)).toBe(X);
  });

  it('(agent compiles, spec §5.6) a result dropped on its way out after its compile was cancelled: the compile event is dropped, not put back; the lines are untied', async () => {
    const { bridge, wait, log, compile } = bound();
    bridge.enqueue(compileEvent);
    const ctx = ctxWith();
    expect((await wait.call({ timeout_s: 1 }, ctx)).structuredContent).toMatchObject({ type: 'compile', compileId: X });
    expect(await tagOf(log)).toBe(X);
    compile.state = 'cancelled'; // the artist cancelled X after the hand-over
    ctx.drops[0]();
    expect(bridge.peek()).toEqual([]);
    expect(bridge.compileDelivered(X)).toBe(false);
    expect(await tagOf(log)).toBeUndefined();
  });
});

describe('(agent compiles) compile_request and the session’s consumer (spec §6.5, §5.6)', () => {
  const bridges: AgentBridge[] = [];
  afterEach(() => {
    for (const b of bridges.splice(0)) b.dispose();
  });
  const session = (consumer?: string) => ({ waitCapSeconds: () => 50, greeted: () => undefined, clientInfo: () => undefined, isOpen: () => true, ...(consumer ? { consumer } : {}) });
  const ID = '20261003-142501';
  const record = { id: ID, graph: 'main', state: 'queued', requestedAt: '2026-10-03T12:25:01.000Z', commit: null, requestedBy: 'agent', requestReason: 'Made it pink' };

  it('the definition: title, the T3 description, {graph?, reason?}, {compile, instructions, replaced?}, WRITE annotations', () => {
    const t = tools.find((x) => x.name === 'compile_request')!;
    expect(t.title).toBe('Request a compile');
    expect(t.description).toBe(
      'Queues a compile — only while you handle a message the user typed that asks for a compile or a build of the app ("…and compile", "build it", "F5"; not "build me a node", which means make one), or whose steps say that it asks for a build, after validate; when in doubt, do not. Leave out graph for the main graph (what F5 compiles). Returns at once: finish the message (reply, set_status Ready), then the compile event comes from a later wait_for_event. A newer request of the same graph replaces one whose event you have not received. Refused while you work on a compile.',
    );
    expect(t.description).not.toContain(CLIENT);
    expect(t.inputSchema).toEqual({
      type: 'object',
      properties: {
        graph: { type: 'string', description: 'Another graph with an App node, only when the user named it; default: the main graph.' },
        reason: { type: 'string', description: 'One short line the user sees, e.g. "Added a reverb after the filter".' },
      },
      required: [],
      additionalProperties: false,
    });
    expect(t.outputSchema).toEqual({ type: 'object', properties: { compile: { type: 'object' }, instructions: { type: 'string' }, replaced: { type: 'array' } }, required: ['compile', 'instructions'] });
    expect(t.annotations).toEqual({ title: 'Request a compile', readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    expect(checkArguments(t.inputSchema, { graph: 'main', reason: 'x' })).toBeNull();
    expect(checkArguments(t.inputSchema, { reason: 5 })).not.toBeNull();
    expect(checkArguments(t.inputSchema, { id: 'x' })).not.toBeNull();
  });

  it('calls ops.requestCompile — the function POST /api/compile/request calls — with by agent, this session as the consumer and the MCP dialect; returns its answer', async () => {
    const answer = { compile: record, instructions: compileRequestedInstructions({ compileId: ID, graph: 'main', replaced: ['20261003-142230'] }, { dialect: 'mcp' }), replaced: ['20261003-142230'] };
    const requestCompile = vi.fn(async () => answer);
    const t = halugraphTools({ ops: { requestCompile } } as unknown as McpServices, session('mcp:7')).find((x) => x.name === 'compile_request')!;
    const r = await t.call({ graph: 'examples/synth', reason: 'Made it pink' }, ctxWith());
    expect(requestCompile).toHaveBeenCalledWith('examples/synth', { by: 'agent', reason: 'Made it pink', consumer: 'mcp:7', dialect: 'mcp' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toEqual(answer);
    await t.call({}, ctxWith());
    expect(requestCompile).toHaveBeenLastCalledWith(undefined, { by: 'agent', reason: undefined, consumer: 'mcp:7', dialect: 'mcp' });
  });

  it('a refusal is an isError result with status, error and hint — the route’s texts unchanged (they name no client command)', async () => {
    const refusals = [
      new StoreError(409, "you can request a compile only while you handle the artist's message that asks for one", 'Tell the artist to press Compile (F5).'),
      new StoreError(429, 'you already requested 4 compiles for this message', `Compile ${ID} is queued: reply to the artist, set your status Ready and wait for it.`),
      new StoreError(400, 'graph "x" has no App node, so it cannot be compiled', 'Graphs with an App node: main. Leave out the graph to compile the main graph.'),
      new StoreError(507, 'your disk is full', 'Delete compiles you no longer need.'),
    ];
    for (const err of refusals) {
      const t = halugraphTools({ ops: { requestCompile: async () => Promise.reject(err) } } as unknown as McpServices, session('mcp:1')).find((x) => x.name === 'compile_request')!;
      const r = await t.call({}, ctxWith());
      expect(r).toMatchObject({ isError: true, structuredContent: { error: err.message, hint: err.hint, status: err.status } });
    }
  });

  it('the session’s consumer reaches every delivery point: wait_for_event (the turn), hello, ask_user / show_dialog (the dialog belongs to the turn), compile_start / compile_progress', async () => {
    const bridge = new AgentBridge();
    bridges.push(bridge);
    const ops = {
      hello: vi.fn(() => ({ project: {}, instructions: 'x', pendingEvents: 0 })),
      compileStart: vi.fn(async (id: string) => ({ ...record, id })),
      compileProgress: vi.fn(async (id: string) => ({ ...record, id })),
    };
    const t = halugraphTools({ bridge, ops } as unknown as McpServices, session('mcp:5'));
    const tool = (name: string) => t.find((x) => x.name === name)!;
    const ev = bridge.enqueue({ type: 'message', text: 'make it pink and compile', instructions: 'do it' });
    expect((await tool('wait_for_event').call({ timeout_s: 1 }, ctxWith())).structuredContent).toMatchObject({ id: ev.id });
    expect(bridge.turn('mcp:5')?.messageId).toBe(ev.id);
    expect(bridge.turn('cli')).toBeNull();
    const asked = await tool('ask_user').call({ question: 'Which pink?', choices: ['Hot', 'Pale'], timeout_s: 0 }, ctxWith());
    const shown = await tool('show_dialog').call({ title: 'Plan', markdown: 'x', actions: ['OK', 'No'], wait: false }, ctxWith());
    expect((await tool('wait_for_event').call({ timeout_s: 0 }, ctxWith())).structuredContent).toMatchObject({ type: 'timeout' });
    expect(bridge.turn('mcp:5')).toBeNull();
    for (const id of [(asked.structuredContent as { dialogId: string }).dialogId, (shown.structuredContent as { dialog: { id: string } }).dialog.id]) {
      bridge.answerDialog(id, bridge.dialog(id)!.actions[0]);
      expect((await tool('wait_for_event').call({ timeout_s: 1 }, ctxWith())).structuredContent).toMatchObject({ type: 'answer', dialogId: id });
      expect(bridge.turn('mcp:5')?.messageId, 'the answer reopens the turn').toBe(ev.id);
    }
    await tool('hello').call({ name: 'Claude Code' }, ctxWith());
    expect(ops.hello).toHaveBeenCalledWith('Claude Code', 'mcp', 'mcp:5');
    await tool('compile_start').call({ id: ID }, ctxWith());
    expect(ops.compileStart).toHaveBeenCalledWith(ID, 'mcp:5');
    await tool('compile_progress').call({ id: ID, text: 'x', progress: 0.5 }, ctxWith());
    expect(ops.compileProgress).toHaveBeenCalledWith(ID, 'x', 0.5, 'mcp:5');
  });

  it('without a consumer (a test session) the MCP default key is "mcp", never the command line’s', async () => {
    const bridge = new AgentBridge();
    bridges.push(bridge);
    const t = halugraphTools({ bridge } as unknown as McpServices, session());
    const ev = bridge.enqueue({ type: 'message', text: 'go', instructions: 'do it' });
    await t.find((x) => x.name === 'wait_for_event')!.call({ timeout_s: 1 }, ctxWith());
    expect(bridge.turn('mcp')?.messageId).toBe(ev.id);
    expect(bridge.turn('cli')).toBeNull();
  });
});

describe('(graphs by default) edit_graphs (spec §3.5, §6.5)', () => {
  it('its texts fit, name every operation and stay short; it hands its arguments on as they are', async () => {
    const def = tools.find((t) => t.name === 'edit_graphs')!;
    const schema = def.inputSchema.properties.ops;
    expect(Buffer.byteLength(def.description!)).toBeLessThanOrEqual(1024);
    expect(Buffer.byteLength(schema.description!)).toBeLessThanOrEqual(1024);
    for (const op of GRAPH_EDIT_OPS) expect(schema.description, op).toMatch(new RegExp(`\\b${op}\\b`));
    expect(def.annotations).toMatchObject({ readOnlyHint: false });
    const editGraphs = vi.fn(async () => ({ changes: [], diagnostics: [] }));
    const t = halugraphTools({ ops: { editGraphs }, bridge: { tasks: () => [] } } as unknown as McpServices, { waitCapSeconds: () => 50, greeted: () => undefined, clientInfo: () => undefined, isOpen: () => true, consumer: 'mcp:4' });
    const args = { ops: [{ op: 'tidy', graph: 'main' }], summary: 'x' };
    expect((await t.find((x) => x.name === 'edit_graphs')!.call(args, ctxWith())).structuredContent).toEqual({ changes: [], diagnostics: [] });
    expect(editGraphs).toHaveBeenCalledWith(args);
  });
});

describe('(background tasks) task_start, task_update, task_show (spec §6.5, §6.6)', () => {
  const session = { waitCapSeconds: () => 50, greeted: () => undefined, clientInfo: () => undefined, isOpen: () => true, consumer: 'mcp:4' };
  const T = 'task-0a1b2c3d';

  it('the definitions: arguments, descriptions, annotations', () => {
    const def = (name: string) => tools.find((t) => t.name === name)!;
    expect(def('task_start').description).toBe(
      'Opens a background task before you hand long work (a compile, anything over about two minutes) to an agent or workflow that runs in the background, so you stay free to talk to the artist. With compile_id it also starts that compile. Returns what to do next. Not for agents that cannot start background agents.',
    );
    expect(def('task_update').description).toBe(
      'The background worker\'s report: one plain-words line per step, with progress. state "blocked" asks the lead for a decision (then end your turn); "done" or "failed" ends a task without a compile; a compile\'s task ends with compile_done.',
    );
    expect(def('task_show').description).toBe('With id: a task and the instructions of its worker. Without id: every open task and the ones that ended last.');
    expect(def('task_start').annotations).toMatchObject({ readOnlyHint: false });
    expect(def('task_start').annotations?.idempotentHint).toBeUndefined();
    expect(def('task_update').annotations).toMatchObject({ readOnlyHint: false, idempotentHint: true });
    expect(def('task_show').annotations).toMatchObject({ readOnlyHint: true });
    const accepts = (name: string, args: Record<string, unknown>) => checkArguments(def(name).inputSchema, args) === null;
    expect(accepts('task_start', { title: 'x', compile_id: '20260101-000000', kind: 'workflow' })).toBe(true);
    for (const bad of [{}, { title: '' }, { title: 'x', compile_id: '' }, { title: 'x', kind: 'robot' }, { title: 'x', compileId: 'y' }]) expect(accepts('task_start', bad), JSON.stringify(bad)).toBe(false);
    for (const state of ['running', 'blocked', 'done', 'failed', 'cancelled']) expect(accepts('task_update', { id: T, text: 'x', progress: 1, state }), state).toBe(true);
    for (const bad of [{ id: T }, { text: 'x' }, { id: T, text: 'x', progress: 2 }, { id: T, text: 'x', state: 'paused' }]) expect(accepts('task_update', bad), JSON.stringify(bad)).toBe(false);
    expect(accepts('task_show', {})).toBe(true);
    expect(accepts('task_show', { id: T })).toBe(true);
  });

  it('call the AgentOps the HTTP routes call, with the session’s consumer and the MCP dialect; a refusal is an isError result', async () => {
    const task = { id: T, title: 'x' };
    const ops = {
      taskStart: vi.fn(async () => ({ task, instructions: 'start' })),
      taskUpdate: vi.fn(async (): Promise<unknown> => ({ task })),
      taskShow: vi.fn(() => ({ task, instructions: 'show' })),
    };
    const t = halugraphTools({ ops, bridge: { tasks: () => [task] } } as unknown as McpServices, session);
    const run = (name: string, args: Record<string, unknown>) => t.find((x) => x.name === name)!.call(args, ctxWith());
    expect((await run('task_start', { title: 'Compile main', compile_id: 'c', kind: 'workflow' })).structuredContent).toEqual({ task, instructions: 'start' });
    expect(ops.taskStart).toHaveBeenCalledWith({ title: 'Compile main', compileId: 'c', kind: 'workflow' }, { consumer: 'mcp:4', dialect: 'mcp' });
    expect((await run('task_update', { id: T, text: 'a', progress: 0.5, state: 'blocked' })).structuredContent).toEqual({ task });
    expect(ops.taskUpdate).toHaveBeenCalledWith(T, { text: 'a', progress: 0.5, state: 'blocked' });
    expect((await run('task_show', { id: T })).structuredContent).toEqual({ task, instructions: 'show' });
    expect(ops.taskShow).toHaveBeenCalledWith(T, 'mcp');
    expect((await run('task_show', {})).structuredContent).toEqual({ tasks: [task] });
    ops.taskUpdate.mockRejectedValueOnce(new StoreError(409, `task ${T} was cancelled`, 'Stop working on it now. A background worker ends its turn; the lead goes on with its loop.'));
    expect(await run('task_update', { id: T, text: 'a' })).toMatchObject({ isError: true, structuredContent: { error: `task ${T} was cancelled`, hint: 'Stop working on it now. A background worker ends its turn; the lead goes on with its loop.', status: 409 } });
  });
});

describe('(auto start, spec §6.5) the wait of a halugraph AI that started by itself', () => {
  /** What the bridge was asked to wait for, in ms. */
  async function asked(over: { unused?: boolean; client?: string; token?: boolean; timeout?: number }): Promise<number> {
    const b = new AgentBridge({ root: '/r' });
    const wait = vi.spyOn(b, 'wait');
    const ac = new AbortController();
    const tool = halugraphTools({ bridge: b, autoUnused: () => over.unused ?? true } as unknown as McpServices, {
      waitCapSeconds: () => 540,
      greeted: () => undefined,
      clientInfo: () => ({ name: over.client ?? 'opencode' }),
      isOpen: () => true,
    }).find((t) => t.name === 'wait_for_event')!;
    const call = tool.call(over.timeout === undefined ? {} : { timeout_s: over.timeout }, { ...ctxWith(ac.signal), hasProgressToken: over.token ?? true });
    await Promise.resolve();
    ac.abort();
    await call;
    b.shutdown();
    return wait.mock.calls[0][0];
  }
  it('is held while unused: a wait that times out costs a model request', async () => {
    expect(await asked({})).toBe(UNUSED_WAIT_MS);
    expect(await asked({ timeout: 540 })).toBe(UNUSED_WAIT_MS);
    // Node's timers end at 2^31 − 1 ms
    expect(UNUSED_WAIT_MS).toBeLessThan(2 ** 31);
  });
  it('typing into its terminal brings the client\'s cap back, also for the wait that is open', async () => {
    vi.useFakeTimers();
    try {
      const b = new AgentBridge({ root: '/r' });
      let used = (): void => undefined;
      const off = vi.fn();
      const services = { bridge: b, autoUnused: () => true, onAutoUsed: (fn: () => void) => ((used = fn), off) } as unknown as McpServices;
      const tool = halugraphTools(services, { waitCapSeconds: () => 540, greeted: () => undefined, clientInfo: () => ({ name: 'opencode' }), isOpen: () => true }).find((t) => t.name === 'wait_for_event')!;
      let result: unknown;
      void tool.call({}, { ...ctxWith(), hasProgressToken: true }).then((r) => (result = r.structuredContent));
      await vi.advanceTimersByTimeAsync(60_000);
      used();
      await vi.advanceTimersByTimeAsync(479_000);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(result).toMatchObject({ type: 'timeout' });
      expect(off).toHaveBeenCalledOnce();
      // used after the cap: over at once
      result = undefined;
      void tool.call({}, { ...ctxWith(), hasProgressToken: true }).then((r) => (result = r.structuredContent));
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(result).toBeUndefined();
      used();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toMatchObject({ type: 'timeout' });
      b.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps the client\'s cap once used, for another client, without progress, and a poll stays a poll', async () => {
    expect(await asked({ unused: false })).toBe(540_000);
    expect(await asked({ client: 'claude-code' })).toBe(540_000);
    expect(await asked({ token: false })).toBe(540_000);
    expect(await asked({ timeout: 0 })).toBe(0);
  });
});
