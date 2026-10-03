/**
 * The scripted fake MCP agent itself (e2e/fake-agents/mcp-agent.mjs, M6 spec §6.5 "Tests"), against a STUB
 * MCP server standing in for the project's relay — no halugraph server, no browser. It pins what the
 * MCP specs rely on: the call sequence of a compile (with ask / report / reference pictures), the build it
 * writes (with `--build-extras` a module script, a picture and a service worker of its own), the preview probes
 * after `compile_done` (`--probe-previews`: `project_info`, then both preview addresses fetched as curl would), resuming after a `shutdown` event or a "not running" error once the relay announces
 * `tools/list_changed`, and that it always stops — and closes its relay — on the end of its stdin (Linux
 * and Windows), SIGTERM (POSIX; Windows has none: the stdin case is its counterpart), `--on-shutdown exit`,
 * `--max-events`, a usage error or a missing relay.
 *
 * The stub is a dependency-free MCP server written into a temp project as `tools/cmd/halugraph-mcp.mjs`:
 * it answers the handshake, lists the tools, plays `wait_for_event` events from a script file, answers the
 * other tools with fixed results, and logs every message it receives (JSON lines) for the assertions.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { removeTreeSync } from '../src/server/testSpawn';
import { MCP_AGENT, startMcpAgent, type McpAgent, type McpAgentStep } from './fake-agents/mcp-agent-driver';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');
const SHA = createHash('sha256').update(PNG).digest('hex');

/** The stub relay: a minimal MCP server over stdio, scripted by `stub-script.json` next to it. */
const STUB = String.raw`
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const here = new URL('.', import.meta.url);
const script = JSON.parse(readFileSync(new URL('stub-script.json', here), 'utf8'));
const LOG = new URL('stub-log.jsonl', here);
const log = (entry) => appendFileSync(LOG, JSON.stringify(entry) + '\n');
log({ dir: 'start', pid: process.pid, mark: process.env.STUB_MARK ?? null, toolTimeoutSec: process.env.HALUGRAPH_MCP_TOOL_TIMEOUT_SEC ?? null, cwd: process.cwd() });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const result = (sc, extra = {}) => ({ content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc, ...extra });
const TOOLS = ['hello', 'wait_for_event', 'notify', 'ask_user', 'report_error', 'compile_start', 'compile_progress', 'compile_done', 'get_graph', 'get_attachment', 'project_info'];
const events = [...(script.events ?? [])];
const failures = { ...(script.failOnce ?? {}) };
const listChanged = (ms) => setTimeout(() => send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }), ms);
// (OpenCode) the two prompts, as halugraph lists them
const PROMPTS = [{ name: 'compile', arguments: [{ name: 'compile_id', required: false }] }, { name: 'review', arguments: [{ name: 'graph', required: false }] }];
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  log({ dir: 'in', msg });
  if (msg.id === undefined) return; // notifications (initialized, cancelled)
  const reply = (r) => send({ jsonrpc: '2.0', id: msg.id, result: r });
  const fail = (code, message) => send({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
  switch (msg.method) {
    case 'initialize':
      return reply({ protocolVersion: msg.params.protocolVersion, capabilities: { tools: { listChanged: true }, prompts: {} }, serverInfo: { name: 'stub', version: '0' }, instructions: 'stub instructions' });
    case 'prompts/list':
      return reply({ prompts: PROMPTS });
    case 'prompts/get':
      return reply({ messages: [{ role: 'user', content: { type: 'text', text: 'prompt ' + msg.params.name + ' ' + JSON.stringify(msg.params.arguments ?? {}) + '\nsecond line' } }] });
    case 'tools/list':
      return reply({ tools: TOOLS.map((name) => ({ name, inputSchema: { type: 'object' } })) });
    case 'ping':
      return reply({});
    case 'tools/call': {
      const { name } = msg.params;
      if (script.crashOn === name) process.exit(3);
      if (failures[name]) {
        const f = failures[name];
        delete failures[name];
        fail(f.code, f.message);
        if (f.listChangedAfterMs !== undefined) listChanged(f.listChangedAfterMs);
        return;
      }
      if (name === 'wait_for_event') {
        const next = events.shift();
        if (!next) return; // block until the agent stops (it then cancels)
        reply(result(next.event));
        if (next.listChangedAfterMs !== undefined) listChanged(next.listChangedAfterMs);
        return;
      }
      if (name === 'ask_user') return reply(result(script.askResult ?? { status: 'answered', action: script.answer ?? 'Blue', dialogId: 'd1' }));
      if (name === 'get_graph') return reply(result(script.graph ?? { name: 'main', nodes: [] }));
      if (name === 'get_attachment') return reply(result({ file: msg.params.arguments.file, mime: 'image/png' }, { content: [{ type: 'image', data: script.imageB64, mimeType: 'image/png' }] }));
      if (name === 'project_info' && script.projectInfo) return reply(result(script.projectInfo));
      return reply(result({ ok: true, tool: name }));
    }
    default:
      return fail(-32601, 'Method not found');
  }
});
process.stdin.on('end', () => {
  log({ dir: 'end' });
  process.exit(0);
});
`;

interface StubLogEntry {
  dir: 'start' | 'in' | 'end';
  pid?: number;
  mark?: string | null;
  toolTimeoutSec?: string | null;
  cwd?: string;
  msg?: { id?: number | string; method: string; params?: { name?: string; arguments?: Record<string, unknown>; requestId?: number | string; clientInfo?: { name: string } } };
}

interface Stub {
  root: string;
  world: string;
  log(): StubLogEntry[];
  /** The tool calls the stub received, in order. */
  calls(): { name: string; arguments: Record<string, unknown> }[];
}

const worlds: string[] = [];
const agents: McpAgent[] = [];
test.afterEach(async () => {
  await Promise.all(agents.splice(0).map((a) => a.stop()));
  for (const w of worlds.splice(0)) removeTreeSync(w);
});

/** A temp project ("proj ✨", a space and unicode on purpose) whose relay is the stub. */
function makeStub(script: Record<string, unknown>, { withRelay = true } = {}): Stub {
  const world = realpathSync(mkdtempSync(join(tmpdir(), 'hlg-mcp-fake-')));
  worlds.push(world);
  const root = join(world, 'proj ✨');
  mkdirSync(join(root, 'tools', 'cmd'), { recursive: true });
  if (withRelay) writeFileSync(join(root, 'tools', 'cmd', 'halugraph-mcp.mjs'), STUB);
  writeFileSync(join(root, 'tools', 'cmd', 'stub-script.json'), JSON.stringify({ imageB64: PNG.toString('base64'), ...script }));
  const logFile = join(root, 'tools', 'cmd', 'stub-log.jsonl');
  const log = () =>
    existsSync(logFile)
      ? readFileSync(logFile, 'utf8')
          .split('\n')
          .filter((l) => l.trim())
          .map((l) => JSON.parse(l) as StubLogEntry)
      : [];
  return {
    root,
    world,
    log,
    calls: () => log().flatMap((e) => (e.dir === 'in' && e.msg?.method === 'tools/call' ? [{ name: e.msg.params!.name!, arguments: e.msg.params!.arguments ?? {} }] : [])),
  };
}

function start(stub: Stub, args: string[] = [], client?: 'opencode'): McpAgent {
  // recorded in the run's ledger with the test's title: the leftover guard watches the agent and its stub relay
  const agent = startMcpAgent({ root: stub.root, world: stub.world, args, label: `mcp-fake-agent.spec.ts › ${test.info().title}`, ...(client ? { client } : {}) });
  agents.push(agent);
  return agent;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0); // Node checks existence (also on Windows: OpenProcess, never a termination)
    return true;
  } catch {
    return false;
  }
}

const compileEvent = (id: string) => ({ type: 'compile', id: `e-${id}`, compileId: id, graph: 'main', paths: { build: `agents/compiles/build/${id}` }, instructions: 'compile it' });
const resolved = {
  name: 'main',
  nodes: [
    { id: 'app', attachments: [{ file: 'assets/0123456789abcdef-sketch.png', name: 'sketch', role: 'reference', mime: 'image/png' }, { file: 'assets/0123456789abcdef-song.wav', name: 'song', role: 'embed', mime: 'audio/wav' }] },
    { id: 'notes', attachments: [{ file: 'assets/fedcba9876543210-notes.pdf', name: 'notes', role: 'reference', mime: 'application/pdf' }] },
  ],
  subgraphs: { ui: { name: 'ui', nodes: [{ id: 'pic', attachments: [{ file: 'assets/0123456789abcdef-sketch.png', name: 'again', role: 'reference', mime: 'image/png' }, { file: 'assets/1111111111111111-mood.webp', name: 'mood', role: 'reference', mime: 'image/webp' }] }] } },
};
const isCalled = (tool: string) => (s: McpAgentStep) => s.step === 'called' && s.tool === tool;

test('a compile over MCP: start, progress, the resolved graph, every reference picture once, ask, report, the build, done — then it waits again', async () => {
  const stub = makeStub({ events: [{ event: compileEvent('c1') }], graph: resolved, answer: 'Blue ✨' });
  const agent = start(stub, ['--name', 'Fake MCP agent ✨', '--ask', 'Which colour?', '--ask-title', 'Colour', '--choice', 'Red', '--choice', 'Blue ✨', '--error', 'The knob has no label', '--error-node', 'app', '--attachments', '--relay-env', 'STUB_MARK=hello ✨', '--wait-timeout', '7']);
  await agent.waitFor(isCalled('compile_done'), { what: 'compile_done' });
  // the next wait is under way (the stub has no more events)
  await expect.poll(() => stub.calls().filter((c) => c.name === 'wait_for_event').length).toBe(2);

  expect(stub.calls().map((c) => c.name)).toEqual([
    'hello',
    'wait_for_event',
    'compile_start',
    'compile_progress',
    'get_graph',
    'get_attachment', // assets/…-sketch.png (also referenced by the subgraph: read once)
    'get_attachment', // the WebP mood board in the subgraph — no embeds, no PDFs
    'ask_user',
    'report_error',
    'compile_done',
    'wait_for_event',
  ]);
  const byName = (n: string) => stub.calls().filter((c) => c.name === n).map((c) => c.arguments);
  expect(byName('hello')).toEqual([{ name: 'Fake MCP agent ✨' }]);
  expect(byName('wait_for_event')).toEqual([{ timeout_s: 7 }, { timeout_s: 7 }]);
  expect(byName('compile_start')).toEqual([{ id: 'c1' }]);
  expect(byName('compile_progress')).toEqual([{ id: 'c1', text: 'Generating modules ✨', progress: 0.5 }]);
  expect(byName('get_graph')).toEqual([{ name: 'main', resolved: true, compile_id: 'c1' }]);
  expect(byName('get_attachment')).toEqual([
    { file: 'assets/0123456789abcdef-sketch.png', compile_id: 'c1' },
    { file: 'assets/1111111111111111-mood.webp', compile_id: 'c1' },
  ]);
  expect(byName('ask_user')).toEqual([{ question: 'Which colour?', title: 'Colour', choices: ['Red', 'Blue ✨'] }]);
  expect(byName('report_error')).toEqual([{ message: 'The knob has no label', severity: 'error', graph: 'main', node: 'app', compile_id: 'c1' }]);
  expect(byName('compile_done')).toEqual([{ id: 'c1', summary: 'built over MCP — Blue ✨' }]);

  // what it saw: the picture's bytes, as MCP image content
  expect(agent.called('get_attachment')[0].images).toEqual([{ mimeType: 'image/png', bytes: PNG.length, sha256: SHA }]);
  // the build: heading, answer (escaped), the pictures it looked at
  const html = readFileSync(join(stub.root, 'agents', 'compiles', 'build', 'c1', 'index.html'), 'utf8');
  expect(html).toContain('<h1>Hello over MCP ✨</h1>');
  expect(html).toContain('<p id="answer">Blue ✨</p>');
  expect(html).toContain(`<li>sketch: image/png, ${PNG.length} bytes</li>`);
  // the relay: started as `node tools/cmd/halugraph-mcp.mjs` in the project root, with --relay-env
  const started = stub.log().find((e) => e.dir === 'start')!;
  expect(started.mark).toBe('hello ✨');
  expect(realpathSync(started.cwd!)).toBe(realpathSync(stub.root));
  const connected = agent.steps().find((s) => s.step === 'connected')!;
  expect(connected).toMatchObject({ server: { name: 'stub' }, instructions: 'stub instructions', protocolVersion: expect.stringMatching(/^20\d\d-\d\d-\d\d$/) });
  expect(agent.steps().find((s) => s.step === 'tools')!.names).toContain('wait_for_event');

  // stopping cancels the blocked wait and closes the relay
  expect(await agent.stop()).toBe(0);
  await expect.poll(() => stub.log().some((e) => e.dir === 'end')).toBe(true);
  expect(alive(started.pid!)).toBe(false);
  expect(agent.steps().at(-1)).toMatchObject({ step: 'exit', code: 0 });
});

test('HTML in an answer is escaped in the build; --max-events stops it after the compile', async () => {
  const stub = makeStub({ events: [{ event: compileEvent('c2') }], answer: '<script>alert(1)</script>' });
  const agent = start(stub, ['--ask', 'Name?', '--max-events', '1']);
  expect(await agent.exited()).toBe(0);
  const html = readFileSync(join(stub.root, 'agents', 'compiles', 'build', 'c2', 'index.html'), 'utf8');
  expect(html).not.toContain('<script>');
  expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  expect(agent.steps().find((s) => s.step === 'stopping')).toMatchObject({ reason: 'handled 1 event(s)' });
});

test('--build-extras: the build also has a module script, a picture and a service worker of its own (cloud-preview.spec.ts)', async () => {
  const stub = makeStub({ events: [{ event: compileEvent('c8') }] });
  const agent = start(stub, ['--build-extras', '--max-events', '1']);
  expect(await agent.exited()).toBe(0);
  const build = join(stub.root, 'agents', 'compiles', 'build', 'c8');
  const html = readFileSync(join(build, 'index.html'), 'utf8');
  expect(html).toContain('<h1>Hello over MCP ✨</h1>');
  // relative references: the build works under any base (/preview/<id>/, /preview/latest/)
  expect(html).toContain('<script type="module" src="app.js"></script>');
  expect(html).toContain('<img id="pic" src="pic.png" alt="a picture of the build">');
  // the module script marks the page when it ran
  const app = readFileSync(join(build, 'app.js'), 'utf8');
  expect(app).toContain("document.documentElement.dataset.moduleRan = 'yes'");
  expect(app).toContain('module ran ✨');
  // a real PNG (an <img> gets a naturalWidth)
  expect(readFileSync(join(build, 'pic.png')).subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  // the build's own service worker: if it ever ran, it leaves a cache named BUILD_SW_CACHE and answers every fetch
  const sw = readFileSync(join(build, 'sw.js'), 'utf8');
  expect(sw).toContain("caches.open('hlg-build-sw-ran')");
  expect(sw).toContain("addEventListener('fetch'");
  expect(agent.steps().find((s) => s.step === 'build')).toMatchObject({ compileId: 'c8', extras: ['app.js', 'pic.png', 'sw.js'] });
  // without the flag: only index.html, as before
  const plain = makeStub({ events: [{ event: compileEvent('c9') }] });
  expect(await start(plain, ['--max-events', '1']).exited()).toBe(0);
  expect(readdirSync(join(plain.root, 'agents', 'compiles', 'build', 'c9'))).toEqual(['index.html']);
});

test('--probe-previews: after compile_done it reads project_info and fetches both preview addresses as curl would (a *.localhost name on loopback, no Fetch Metadata, no cookie)', async () => {
  const seen: { host: string; path: string; headers: http.IncomingHttpHeaders }[] = [];
  const server = http.createServer((req, res) => {
    seen.push({ host: String(req.headers.host), path: String(req.url), headers: req.headers });
    if (req.headers.host === `127.0.0.1:${port()}`) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<h1>Hello over MCP ✨</h1>');
    }
    res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'hlg_preview_state=x; Path=/' });
    res.end('Open this preview from halugraph. Inside a halugraph workspace, use hosted.localPreviewBaseUrl ✨');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = () => (server.address() as { port: number }).port;
  try {
    const local = `http://127.0.0.1:${port()}/preview/`;
    const pub = `http://abcdefghijklmnop.hlgpv.localhost:${port()}/preview/`;
    const stub = makeStub({ events: [{ event: compileEvent('c10') }], projectInfo: { root: '/w', hlg: {}, version: '0', url: 'http://127.0.0.1:1/', previewBaseUrl: pub, hosted: { localPreviewBaseUrl: local } } });
    const agent = start(stub, ['--probe-previews', '--max-events', '1']);
    expect(await agent.exited()).toBe(0);
    // after compile_done, before the next wait
    expect(stub.calls().map((c) => c.name)).toEqual(['hello', 'wait_for_event', 'compile_start', 'compile_progress', 'get_graph', 'compile_done', 'project_info']);
    const probes = agent.steps().filter((s) => s.step === 'probe');
    expect(probes).toEqual([
      expect.objectContaining({ which: 'local', url: `${local}latest/`, status: 200, body: '<h1>Hello over MCP ✨</h1>' }),
      expect.objectContaining({ which: 'public', url: `${pub}latest/`, status: 401, body: expect.stringContaining('hosted.localPreviewBaseUrl ✨') }),
    ]);
    // the public name reached the server as its Host (connected to loopback, as curl does for *.localhost)
    expect(seen.map((s) => `${s.host} ${s.path}`)).toEqual([`127.0.0.1:${port()} /preview/latest/`, `abcdefghijklmnop.hlgpv.localhost:${port()} /preview/latest/`]);
    for (const s of seen) {
      expect(Object.keys(s.headers).filter((k) => k.startsWith('sec-fetch-') || k === 'cookie' || k === 'origin')).toEqual([]);
    }

    // a project server without hosted.localPreviewBaseUrl (local mode, an older one): only the public address
    const older = makeStub({ events: [{ event: compileEvent('c11') }], projectInfo: { root: '/w', hlg: {}, version: '0', url: 'http://127.0.0.1:1/', previewBaseUrl: pub } });
    const agent2 = start(older, ['--probe-previews', '--max-events', '1']);
    expect(await agent2.exited()).toBe(0);
    expect(agent2.steps().filter((s) => s.step === 'probe')).toEqual([
      expect.objectContaining({ which: 'local', skipped: 'no hosted.localPreviewBaseUrl' }),
      expect.objectContaining({ which: 'public', url: `${pub}latest/`, status: 401 }),
    ]);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('a question the artist cancelled (or that is still pending) is written as such, the compile still finishes', async () => {
  for (const [id, askResult, shown] of [
    ['c5', { status: 'cancelled', dialogId: 'd1' }, '(cancelled)'],
    ['c6', { status: 'pending', dialogId: 'd2' }, '(pending)'],
    ['c7', { status: 'answered', action: 'Submit', text: 'typed ✨', dialogId: 'd3' }, 'Submit'],
  ] as const) {
    const stub = makeStub({ events: [{ event: compileEvent(id) }], askResult });
    const agent = start(stub, ['--ask', 'Name?', '--max-events', '1']);
    expect(await agent.exited()).toBe(0);
    expect(readFileSync(join(stub.root, 'agents', 'compiles', 'build', id, 'index.html'), 'utf8')).toContain(`<p id="answer">${shown}</p>`);
    expect(stub.calls().at(-1)).toEqual({ name: 'compile_done', arguments: { id, summary: `built over MCP — ${shown}` } });
  }
});

test('a message is answered with notify; timeouts are waited through', async () => {
  const stub = makeStub({ events: [{ event: { type: 'timeout', instructions: 'again' } }, { event: { type: 'message', text: 'make it blue ✨', instructions: 'do it' } }] });
  const agent = start(stub, ['--max-events', '1']);
  expect(await agent.exited()).toBe(0);
  expect(stub.calls().map((c) => c.name)).toEqual(['hello', 'wait_for_event', 'wait_for_event', 'notify']);
  expect(stub.calls().at(-1)!.arguments).toEqual({ message: 'fake MCP agent got: make it blue ✨', level: 'success' });
});

test('a shutdown event: it waits for the relay to announce halugraph again (tools/list_changed), greets again, then waits for work', async () => {
  const stub = makeStub({
    events: [{ event: { type: 'shutdown', instructions: 'stopped' }, listChangedAfterMs: 400 }, { event: { type: 'message', text: 'back ✨', instructions: 'do it' } }],
  });
  const agent = start(stub, ['--max-events', '1']);
  expect(await agent.exited()).toBe(0);
  const steps = agent.steps().map((s) => s.step);
  // shutdown → (nothing until list_changed) → the client re-lists the tools → wait → message
  const iShutdown = agent.steps().findIndex((s) => s.step === 'event' && (s.event as { type: string }).type === 'shutdown');
  const iChanged = steps.indexOf('list_changed');
  expect(iShutdown).toBeGreaterThan(-1);
  expect(iChanged).toBeGreaterThan(iShutdown);
  expect(agent.steps()[iChanged].tools).toContain('wait_for_event');
  expect(stub.log().filter((e) => e.msg?.method === 'tools/list').length).toBeGreaterThanOrEqual(2); // ours + the client's re-list
  expect(stub.calls().map((c) => c.name)).toEqual(['hello', 'wait_for_event', 'hello', 'wait_for_event', 'notify']);
  // and not before the relay said so
  const iHello2 = agent.steps().findIndex((s, i) => i > iChanged && s.step === 'called' && s.tool === 'hello');
  expect(iHello2).toBeGreaterThan(iChanged);
});

test('--on-shutdown exit: a shutdown event ends it (and its relay)', async () => {
  const stub = makeStub({ events: [{ event: { type: 'shutdown', instructions: 'stopped' } }] });
  const agent = start(stub, ['--on-shutdown', 'exit']);
  expect(await agent.exited()).toBe(0);
  expect(agent.steps().find((s) => s.step === 'stopping')).toMatchObject({ reason: 'halugraph stopped (shutdown event)' });
  await expect.poll(() => stub.log().some((e) => e.dir === 'end')).toBe(true);
});

test('halugraph not running (the relay\'s -32000): the call is retried once the relay announces it is back', async () => {
  const stub = makeStub({
    events: [{ event: compileEvent('c3') }],
    failOnce: { compile_start: { code: -32000, message: 'halugraph is not running for this project — ask the user to start it', listChangedAfterMs: 300 } },
  });
  const agent = start(stub, ['--max-events', '1']);
  expect(await agent.exited()).toBe(0);
  expect(agent.steps().find((s) => s.step === 'call-error')).toMatchObject({ tool: 'compile_start', code: -32000 });
  expect(stub.calls().map((c) => c.name)).toEqual(['hello', 'wait_for_event', 'compile_start', 'compile_start', 'compile_progress', 'get_graph', 'compile_done']);
});

test('any other JSON-RPC error fails the step loudly (no silent retry)', async () => {
  const stub = makeStub({ events: [{ event: compileEvent('c4') }], failOnce: { compile_start: { code: -32602, message: 'bad id' } } });
  const agent = start(stub);
  expect(await agent.exited()).toBe(1);
  expect(agent.steps().find((s) => s.step === 'fatal')).toMatchObject({ code: -32602 });
  expect(stub.calls().filter((c) => c.name === 'compile_start')).toHaveLength(1);
});

test('the end of its stdin stops it: the blocked wait is cancelled and the relay\'s stdin ends (Linux and Windows)', async () => {
  const stub = makeStub({ events: [] });
  const agent = start(stub);
  await agent.waitFor(isCalled('hello'));
  await expect.poll(() => stub.calls().some((c) => c.name === 'wait_for_event')).toBe(true);
  const relayPid = stub.log().find((e) => e.dir === 'start')!.pid!;
  agent.closeStdin();
  expect(await agent.exited()).toBe(0);
  const log = stub.log();
  const wait = log.find((e) => e.msg?.method === 'tools/call' && e.msg.params?.name === 'wait_for_event')!;
  expect(log.some((e) => e.msg?.method === 'notifications/cancelled' && e.msg.params?.requestId === wait.msg!.id)).toBe(true);
  expect(log.at(-1)).toMatchObject({ dir: 'end' });
  await expect.poll(() => alive(relayPid)).toBe(false);
});

test('SIGTERM stops it the same way (POSIX; Windows has no SIGTERM — the stdin test above is its counterpart)', async () => {
  test.skip(process.platform === 'win32', 'Windows has no SIGTERM: a process cannot be signalled gracefully there (the stdin-end test covers the stop)');
  const stub = makeStub({ events: [] });
  const agent = start(stub);
  await agent.waitFor(isCalled('hello'));
  agent.child.kill('SIGTERM');
  expect(await agent.exited()).toBe(0);
  expect(agent.steps().find((s) => s.step === 'stopping')).toMatchObject({ reason: 'SIGTERM' });
  await expect.poll(() => stub.log().some((e) => e.dir === 'end')).toBe(true);
});

test('a relay that dies mid-session ends the agent with exit 1 (never a silent hang)', async () => {
  const stub = makeStub({ events: [{ event: { type: 'message', text: 'boom', instructions: 'do it' } }], crashOn: 'notify' });
  const agent = start(stub);
  expect(await agent.exited()).toBe(1);
  expect(agent.steps().find((s) => s.step === 'stopping')).toMatchObject({ reason: 'the relay closed the connection' });
});

test('no relay in the project (an old project): it says so and exits 1 at once', async () => {
  const stub = makeStub({}, { withRelay: false });
  const agent = start(stub);
  expect(await agent.exited()).toBe(1);
  expect(agent.steps().map((s) => s.step)).toEqual(expect.arrayContaining(['started', 'connect-error', 'stopping', 'exit']));
  expect(agent.stderr()).toMatch(/relay: .*(Cannot find module|ERR_MODULE_NOT_FOUND)/);
});

/** The stub's incoming messages (requests and notifications) in order, with the time they were logged. */
const incoming = (stub: Stub) => stub.log().flatMap((e) => (e.dir === 'in' && e.msg ? [e.msg] : []));

test('(OpenCode) --late-cancel: ~300 ms after every finished tool call a notifications/cancelled for it, never for a call still running', async () => {
  const stub = makeStub({ events: [{ event: { type: 'message', text: 'once ✨', instructions: 'do it' } }] });
  const agent = start(stub, ['--late-cancel']);
  // hello, the first wait (the message) and notify finished; the second wait blocks (no more events)
  await agent.waitFor((s) => s.step === 'late-cancel' && s.tool === 'notify', { what: 'the late cancel of notify' });
  await expect.poll(() => stub.calls().filter((c) => c.name === 'wait_for_event').length).toBe(2);
  const msgs = incoming(stub);
  const calls = msgs.filter((m) => m.method === 'tools/call');
  const [hello, wait1, notify, wait2] = calls;
  expect(calls.map((c) => c.params!.name)).toEqual(['hello', 'wait_for_event', 'notify', 'wait_for_event']);
  const cancels = () => incoming(stub).filter((m) => m.method === 'notifications/cancelled').map((m) => m.params!.requestId);
  expect(cancels()).toEqual([hello.id, wait1.id, notify.id]);
  // each cancel came after its call (and its answer: the agent logs when it sent it, ≥ 250 ms after the result)
  for (const c of [hello, wait1, notify]) expect(msgs.findIndex((m) => m.method === 'notifications/cancelled' && m.params!.requestId === c.id)).toBeGreaterThan(msgs.indexOf(c));
  const late = agent.steps().filter((s) => s.step === 'late-cancel');
  expect(late.map((s) => [s.tool, s.requestId])).toEqual([
    ['hello', hello.id],
    ['wait_for_event', wait1.id],
    ['notify', notify.id],
  ]);
  for (const s of late) expect(Number(s.afterMs)).toBeGreaterThanOrEqual(250);
  // the blocked second wait is not cancelled while it runs …
  await new Promise((r) => setTimeout(r, 700));
  expect(cancels()).not.toContain(wait2.id);
  // … only by the stop (the client's own cancel), once
  expect(await agent.stop()).toBe(0);
  expect(cancels().filter((id) => id === wait2.id)).toHaveLength(1);
});

test('(OpenCode) --placeholder-prompts: prompts/list and prompts/get with "$1" for every argument, before hello and between two waits', async () => {
  const stub = makeStub({ events: [{ event: { type: 'message', text: 'hi', instructions: 'do it' } }] });
  const agent = start(stub, ['--placeholder-prompts']);
  await expect.poll(() => stub.calls().filter((c) => c.name === 'wait_for_event').length).toBe(2);
  const methods = incoming(stub)
    .filter((m) => m.id !== undefined && m.method !== 'initialize' && m.method !== 'tools/list')
    .map((m) => (m.method === 'tools/call' ? m.params!.name : m.method === 'prompts/get' ? `get ${m.params!.name} ${JSON.stringify(m.params!.arguments)}` : m.method));
  const fetch = ['prompts/list', 'get compile {"compile_id":"$1"}', 'get review {"graph":"$1"}'];
  expect(methods).toEqual([...fetch, 'hello', 'wait_for_event', ...fetch, 'notify', 'wait_for_event']);
  const prompts = agent.steps().filter((s) => s.step === 'prompt');
  expect(prompts.map((s) => [s.when, s.name, s.arguments, s.firstLine])).toEqual([
    ['start', 'compile', { compile_id: '$1' }, 'prompt compile {"compile_id":"$1"}'],
    ['start', 'review', { graph: '$1' }, 'prompt review {"graph":"$1"}'],
    ['between waits', 'compile', { compile_id: '$1' }, 'prompt compile {"compile_id":"$1"}'],
    ['between waits', 'review', { graph: '$1' }, 'prompt review {"graph":"$1"}'],
  ]);
  expect(prompts[0].text).toBe('prompt compile {"compile_id":"$1"}\nsecond line');
  expect(await agent.stop()).toBe(0);
});

test('(OpenCode) --no-hello-name: hello without a name (the server names the agent from clientInfo)', async () => {
  const stub = makeStub({ events: [] });
  const agent = start(stub, ['--no-hello-name', '--client-name', 'opencode']);
  await agent.waitFor(isCalled('hello'));
  expect(stub.calls()[0]).toEqual({ name: 'hello', arguments: {} });
  expect(incoming(stub).find((m) => m.method === 'initialize')!.params!.clientInfo!.name).toBe('opencode');
  expect(await agent.stop()).toBe(0);
});

test('(OpenCode) the driver\'s client "opencode": clientInfo "opencode", the relay environment read from the project\'s opencode.json, late cancels, placeholder prompts', async () => {
  const stub = makeStub({ events: [] });
  // a project's opencode.json as seeded (only what the driver reads matters here)
  writeFileSync(join(stub.root, 'opencode.json'), JSON.stringify({ mcp: { halugraph: { type: 'local', command: ['node', 'tools/cmd/halugraph-mcp.mjs'], timeout: 600000, environment: { HALUGRAPH_MCP_TOOL_TIMEOUT_SEC: '612' } } } }));
  const agent = start(stub, [], 'opencode');
  await agent.waitFor((s) => s.step === 'late-cancel' && s.tool === 'hello', { what: 'the late cancel of hello' });
  expect(incoming(stub).find((m) => m.method === 'initialize')!.params!.clientInfo!.name).toBe('opencode');
  expect(stub.log().find((e) => e.dir === 'start')!.toolTimeoutSec).toBe('612');
  expect(agent.steps().filter((s) => s.step === 'prompt' && s.when === 'start').map((s) => s.name)).toEqual(['compile', 'review']);
  expect(await agent.stop()).toBe(0);
  // without an opencode.json the preset refuses (a project made before OpenCode support): no agent starts
  const old = makeStub({ events: [] });
  expect(() => start(old, [], 'opencode')).toThrow(/opencode\.json/);
});

test.describe('usage errors exit 2 with the reason', () => {
  for (const [args, reason] of [
    [['--on-shutdown', 'later'], '--on-shutdown must be resume or exit'],
    [['--max-events', '0'], '--max-events must be a number ≥ 1'],
    [['--wait-timeout', 'soon'], '--wait-timeout must be a number ≥ 0'],
    [['--wait-timeout', ''], '--wait-timeout must be a number ≥ 0'],
    [['--relay-env', 'NOEQUALS'], '--relay-env wants K=V'],
    [['--choice', 'Red'], '--ask-title / --choice need --ask'],
    [['--name', '  '], '--name must not be blank'],
    [['--error-severity', 'fatal'], '--error-severity must be error, warning or info'],
    [['--ask'], '--ask needs a value'],
    [['--bogus'], 'unknown option "--bogus"'],
  ] as const) {
    test(`${args.join(' ') || '(empty)'}`, () => {
      const r = spawnSync(process.execPath, [MCP_AGENT, ...args], { encoding: 'utf8', input: '', timeout: 30_000, windowsHide: true });
      expect(r.status, r.stderr).toBe(2);
      expect(r.stderr).toContain(reason);
      expect(r.stdout).toBe('');
    });
  }
});
