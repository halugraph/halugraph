/**
 * The tool layer's pure parts and its definitions (spec §6.5 "Tools"): results, errors, the blocking
 * helper, argument mapping like the client's, attachment paths — and that every tool an MCP instruction
 * text names exists and accepts the arguments the text shows. Behaviour against a real project is in
 * integration.test.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { compilePaths } from '../compiles';
import { AgentBridge, type NewAgentEvent } from '../bridge';
import { CLIENT, answerInstructions, cancelInstructions, compileInstructions, helloInstructions, messageInstructions, mcpServerInstructions } from '../instructions';
import { StoreError } from '../paths';
import { checkArguments } from './schema';
import { CONNECTION_CLOSED, type RequestContext } from './protocol';
import { PROGRESS_INTERVAL_MS, agentNameFor, attachmentPath, awaitWaiter, blockMs, diagnosticFromArgs, errorResult, halugraphTools, mcpHint, okResult, toolErrorResult, type McpServices } from './tools';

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
    const texts = [
      compileInstructions({ compileId: ID, graph: 'g', paths: compilePaths(ID), diagnostics: [], previewUrl: '/p/', previous: ID }, { dialect: 'mcp', attachments: { reference: 1, embed: 1 } }),
      messageInstructions({ text: 't' }, { dialect: 'mcp' }),
      answerInstructions({ dialogId: 'd', title: 't', action: 'a' }, { dialect: 'mcp' }),
      cancelInstructions(ID, { dialect: 'mcp' }),
      helloInstructions({ project, pendingEvents: 1, openDialogs: 1, dialect: 'mcp' }),
      mcpServerInstructions({ projectName: 'P' }),
    ].join('\n');
    const byName = new Map(tools.map((t) => [t.name, t]));
    const calls = [...texts.matchAll(/\b([a-z]+(?:_[a-z]+)*) (\{"[^{}\n]*\})/g)];
    expect(calls.length).toBeGreaterThan(10);
    for (const [, name, json] of calls) {
      const tool = byName.get(name);
      expect(tool, `${name} named in a text`).toBeDefined();
      const args = JSON.parse(json) as Record<string, unknown>;
      // placeholders like "<why>" are strings where the schema wants strings: the shape must fit
      expect(checkArguments(tool!.inputSchema, args), `${name} ${json}`).toBeNull();
    }
    for (const bare of ['wait_for_event', 'list_events', 'validate', 'hello', 'notify', 'ask_user', 'show_dialog', 'compile_done']) expect(byName.has(bare), bare).toBe(true);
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
  function bound(): { bridge: AgentBridge; wait: (typeof tools)[number]; log: (typeof tools)[number] } {
    const bridge = new AgentBridge();
    bridges.push(bridge);
    const t = halugraphTools({ bridge } as unknown as McpServices, session);
    return { bridge, wait: t.find((x) => x.name === 'wait_for_event')!, log: t.find((x) => x.name === 'log')! };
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
});
