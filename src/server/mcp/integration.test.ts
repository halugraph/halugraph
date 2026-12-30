/**
 * The MCP endpoint against the REAL server (spec §6.5 "Tests"): `startServer` in-process on a fresh temp
 * project, driven by the official MCP client (`@modelcontextprotocol/client` — its zod schemas and the
 * tools' outputSchemas are the conformance check) over the agent socket (on Windows the named pipe)
 * through the test-only upgrade transport (testTransport.ts; the relay itself is tested with the
 * template). Covers every tool, resources + subscriptions on real file edits, prompts, logging, image
 * content of the seeded sketch, the wait caps, progress, cancellation, the security rules, the shutdown
 * event and a restart. Parallel-safe: temp project + HALUGRAPH_HOME, ephemeral ports, deterministic git.
 * Runs on Linux and on real Windows. *(OpenCode)* The `opencode` cap rows, an agent named "OpenCode" from its
 * `clientInfo`, its placeholder prompt fetches, and the relay hints naming `opencode.json`. *(agent compiles)* `compile_request`
 * over a real session: message → request → the compile event; a turn reopened by a late answer; a retry after a
 * dropped connection (still running: the 409 names the queued compile; after a restart: press F5).
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Client, ResourceNotFoundError } from '@modelcontextprotocol/client';
import WebSocket from 'ws';
import { MCP_ENV_HEADER, MCP_PATH, MCP_UPGRADE_PROTOCOL } from '../../shared/api';
import type { AgentEvent } from '../../shared/types';
import { CLIENT, MCP_PROCESS_NOTE, timeoutInstructions } from '../instructions';
import { startServer, type RunningServer, type StartOptions } from '../server';
import { removeTree } from '../testSpawn';
import { UpgradeTransport, openUpgrade, type UpgradeTarget } from './testTransport';

const WIN = process.platform === 'win32';
const SKETCH = 'assets/3cc0cd5b86f24ceb-tap-the-bell.sketch.png';
const CHIME = 'assets/4c6c216fde7979a9-chime.wav';

/** Every tool of the spec §6.5 table. */
const SPEC_TOOLS = [
  'hello',
  'wait_for_event',
  'list_events',
  'ask_user',
  'show_dialog',
  'dialog_wait',
  'dialog_cancel',
  'notify',
  'set_status',
  'clear_status',
  'report_error',
  'list_errors',
  'clear_errors',
  'log',
  'compile_start',
  'compile_progress',
  'compile_done',
  'list_compiles',
  'project_info',
  'list_graphs',
  'list_nodes',
  'get_graph',
  'edit_graphs', // *(graphs by default)*
  'get_node',
  'validate',
  'get_attachment',
  'compile_request', // *(agent compiles)*
  'task_start', // *(background tasks)*
  'task_update',
  'task_show',
];
const READ_ONLY = ['list_events', 'dialog_wait', 'list_errors', 'list_compiles', 'project_info', 'list_graphs', 'list_nodes', 'get_graph', 'get_node', 'validate', 'get_attachment', 'task_show'];

const tmpDirs: string[] = [];
const savedHome = process.env.HALUGRAPH_HOME;
let base: string;
let gitEnv: NodeJS.ProcessEnv;
let server: RunningServer;
let root: string;
const clients: Client[] = [];
const servers: RunningServer[] = [];

async function startOn(dir: string, extra: Partial<StartOptions> = {}): Promise<RunningServer> {
  const s = await startServer({ root: dir, port: 0, uiDir: null, git: { env: gitEnv }, terminal: { enabled: false }, mcp: { progressIntervalMs: 100 }, ...extra });
  servers.push(s);
  return s;
}

function agentTarget(s: RunningServer = server): UpgradeTarget {
  if (!s.socket) throw new Error('the server has no agent socket');
  return { socketPath: s.socket };
}

function tcpTarget(s: RunningServer = server): UpgradeTarget {
  const u = new URL(s.url);
  return { host: u.hostname, port: Number(u.port) };
}

interface Connected {
  client: Client;
  transport: UpgradeTransport;
}

async function connect(info: { name: string; version: string } = { name: 'test-client', version: '1.0.0' }, opts: { headers?: Record<string, string | null>; target?: UpgradeTarget; auto?: boolean } = {}): Promise<Connected> {
  const transport = new UpgradeTransport(opts.target ?? agentTarget(), opts.headers);
  const client = new Client(info, { capabilities: {}, ...(opts.auto ? { versionNegotiation: { mode: 'auto' } } : {}) });
  await client.connect(transport);
  clients.push(client);
  await client.listTools(); // caches the outputSchemas: every later result is validated against them
  return { client, transport };
}

type ToolResultShape = { content: { type: string; text?: string; data?: string; mimeType?: string }[]; structuredContent?: Record<string, any>; isError?: boolean };

async function call(client: Client, name: string, args: Record<string, unknown> = {}, options: Parameters<Client['callTool']>[1] = {}): Promise<ToolResultShape> {
  const r = (await client.callTool({ name, arguments: args }, options)) as ToolResultShape;
  // every result: structuredContent (an object) and its JSON text copy
  expect(typeof r.structuredContent, name).toBe('object');
  const text = r.content.find((c) => c.type === 'text');
  expect(JSON.parse(text?.text ?? 'null'), name).toEqual(r.structuredContent);
  return r;
}

async function ok(client: Client, name: string, args: Record<string, unknown> = {}, options: Parameters<Client['callTool']>[1] = {}): Promise<Record<string, any>> {
  const r = await call(client, name, args, options);
  expect(r.isError, `${name} → ${JSON.stringify(r.structuredContent)}`).toBeFalsy();
  return r.structuredContent!;
}

async function rpcError(p: Promise<unknown>): Promise<{ code: number; message: string }> {
  try {
    await p;
  } catch (err) {
    return err as { code: number; message: string };
  }
  throw new Error('expected a JSON-RPC error');
}

/** UI-side request over TCP. */
async function ui(method: string, urlPath: string, body?: unknown, s: RunningServer = server): Promise<any> {
  const res = await fetch(s.url + urlPath.replace(/^\//, ''), {
    method,
    headers: body === undefined ? (method === 'GET' ? {} : { 'content-type': 'application/json' }) : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  expect(res.status, `${method} ${urlPath} → ${text}`).toBeLessThan(300);
  return text ? JSON.parse(text) : null;
}

async function waitFor<T>(fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, ms = 10_000, what = 'condition'): Promise<T> {
  const until = performance.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (performance.now() > until) throw new Error(`waitFor timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Drain queued events so a test starts from an empty queue. */
async function drain(client: Client): Promise<void> {
  for (;;) {
    const e = await ok(client, 'wait_for_event', { timeout_s: 0 });
    if (e.type === 'timeout') return;
  }
}

function noClientCommands(text: string): void {
  expect(text.split(MCP_PROCESS_NOTE).join('')).not.toContain(CLIENT);
}

beforeAll(async () => {
  base = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-mcp-int-')));
  tmpDirs.push(base);
  process.env.HALUGRAPH_HOME = path.join(base, 'home');
  const cfg = path.join(base, 'gitconfig');
  await fsp.writeFile(cfg, '');
  gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: base, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE']) delete gitEnv[k];
  root = path.join(base, 'my synth ✨');
  server = await startOn(root, { name: 'MCP Test ✨' });
}, 30_000);

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close().catch(() => undefined)));
});

afterAll(async () => {
  await Promise.all(servers.map((s) => s.close()));
  if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
  else process.env.HALUGRAPH_HOME = savedHome;
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
});

// ---------------------------------------------------------------------------

describe('handshake and listing', () => {
  it('the official client connects over the agent socket (Windows: the named pipe): 2025-11-25, capabilities, server info, instructions', async () => {
    const { client } = await connect();
    expect(client.getNegotiatedProtocolVersion()).toBe('2025-11-25');
    expect(client.getServerCapabilities()).toEqual({ tools: { listChanged: true }, logging: {}, resources: { subscribe: true, listChanged: true }, prompts: { listChanged: true } });
    expect(client.getServerVersion()).toMatchObject({ name: 'halugraph', version: server.info().version });
    const instructions = client.getInstructions() ?? '';
    expect(instructions).toContain('"MCP Test ✨"');
    expect(instructions).toMatch(/hello first.*wait_for_event/s);
    expect(Buffer.byteLength(instructions)).toBeLessThan(1024);
  });

  it('a 2026-era client in auto mode falls back to the 2025 handshake (server/discover → -32601)', async () => {
    const { client, transport } = await connect({ name: 'auto-client', version: '9' }, { auto: true });
    expect(client.getNegotiatedProtocolVersion()).toBe('2025-11-25');
    const discover = transport.received.map((l) => JSON.parse(l)).find((m) => m.error?.code === -32601);
    expect(discover).toBeDefined();
  });

  it('tools/list: exactly the spec §6.5 tools, with input / output schemas, annotations and short descriptions', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...SPEC_TOOLS].sort());
    for (const t of tools) {
      expect(t.inputSchema.type, t.name).toBe('object');
      expect((t.inputSchema as { additionalProperties?: boolean }).additionalProperties, t.name).toBe(false);
      expect(t.outputSchema?.type, t.name).toBe('object');
      expect(t.annotations, t.name).toMatchObject({ destructiveHint: false, openWorldHint: false, readOnlyHint: READ_ONLY.includes(t.name) });
      expect(Buffer.byteLength(t.description ?? ''), t.name).toBeLessThan(1024);
      expect(t.description, t.name).not.toContain(CLIENT);
      expect(t.title, t.name).toBeTruthy();
    }
  });

  it('older protocol versions are echoed; a 2026-era request is answered with 2025-11-25 (raw lines)', async () => {
    for (const [asked, answered] of [
      ['2024-11-05', '2024-11-05'],
      ['2025-03-26', '2025-03-26'],
      ['2025-06-18', '2025-06-18'],
      ['2026-07-28', '2025-11-25'],
    ]) {
      const t = new UpgradeTransport(agentTarget());
      const got = new Promise<any>((resolve) => (t.onmessage = (m) => resolve(m)));
      await t.start();
      await t.sendRaw(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: asked, capabilities: {}, clientInfo: { name: 'raw', version: '0' } } }));
      expect((await got).result.protocolVersion).toBe(answered);
      await t.close();
    }
  });
});

describe('the agent loop over MCP', () => {
  it('hello: the agent is connected with transport "mcp", named after the client; the instructions use the tools', async () => {
    const { client } = await connect({ name: 'claude-code', version: '2.1.286' });
    const hello = await ok(client, 'hello');
    expect(hello.project.root).toBe(root);
    expect(typeof hello.pendingEvents).toBe('number');
    expect(hello.instructions).toContain('2. wait_for_event');
    noClientCommands(hello.instructions);
    const state = await ui('GET', '/api/state');
    expect(state.agent).toMatchObject({ connected: true, name: 'Claude Code', transport: 'mcp' });
    expect(state.log.at(-1).text).toBe('Agent connected (MCP)');
  });

  // a model copied the first example of the manual: the client knows better
  it('an OpenCode that says hello as "Claude Code" is OpenCode, also for the instructions of the command-line client', async () => {
    const { client } = await connect({ name: 'opencode', version: '1.19.6' });
    await ok(client, 'hello', { name: 'Claude Code' });
    expect((await ui('GET', '/api/state')).agent).toMatchObject({ name: 'OpenCode', transport: 'mcp' });
    const timeout = (await ui('POST', '/api/agent/wait', { timeout: 0 })) as { instructions: string };
    expect(timeout.instructions).toBe(timeoutInstructions('OpenCode'));
    expect(timeout.instructions).toContain('(bash tool timeout 600000 ms)');
  });

  it('a client halugraph does not know keeps the name it gives', async () => {
    const { client } = await connect({ name: 'x-agent', version: '1' });
    await ok(client, 'hello', { name: 'Garden ✨' });
    expect((await ui('GET', '/api/state')).agent.name).toBe('Garden ✨');
    await ok(client, 'hello');
    expect((await ui('GET', '/api/state')).agent.name).toBe('x-agent');
  });

  it('wait_for_event delivers a queued message with the MCP instructions; timeout_s 0 → a timeout event', async () => {
    const { client } = await connect();
    await drain(client);
    await ui('POST', '/api/agent/message', { text: 'make it blue', context: { graph: 'main', nodes: ['app'] } });
    const event = await ok(client, 'wait_for_event', { timeout_s: 5 });
    expect(event).toMatchObject({ type: 'message', text: 'make it blue', context: { graph: 'main', nodes: ['app'] } });
    expect(event.instructions).toContain('set_status {"key":"agent"');
    expect(event.instructions).toContain('call wait_for_event again');
    noClientCommands(event.instructions);
    const timeout = await ok(client, 'wait_for_event', { timeout_s: 0 });
    expect(timeout.type).toBe('timeout');
    expect(timeout.instructions).toMatch(/^Nothing happened\. Call wait_for_event again/);
  });

  it('wait_for_event blocks for timeout_s, sends increasing progress with the cap as total, then answers timeout', async () => {
    const { client } = await connect();
    await drain(client);
    const progress: { progress: number; total?: number }[] = [];
    const started = performance.now();
    const event = await ok(client, 'wait_for_event', { timeout_s: 1 }, { onprogress: (p) => progress.push(p) });
    const elapsed = performance.now() - started;
    expect(event.type).toBe('timeout');
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(5000);
    expect(progress.length).toBeGreaterThanOrEqual(1);
    for (let i = 1; i < progress.length; i++) expect(progress[i].progress).toBeGreaterThan(progress[i - 1].progress);
    expect(progress.every((p) => p.total === 1)).toBe(true);
  });

  it.each([
    ['claude-code', { [MCP_ENV_HEADER]: JSON.stringify({ autoBackgroundMs: '0' }) }, 540],
    ['claude-code', {}, 100],
    ['codex-mcp-client', { [MCP_ENV_HEADER]: JSON.stringify({ toolTimeoutSec: '600' }) }, 540],
    ['codex-mcp-client', {}, 240],
    ['opencode', { [MCP_ENV_HEADER]: JSON.stringify({ toolTimeoutSec: '600' }) }, 540],
    ['opencode', {}, 50],
    ['some-client', { [MCP_ENV_HEADER]: JSON.stringify({ autoBackgroundMs: '0', toolTimeoutSec: '600' }) }, 50],
  ])('the cap for %s %j is %d s (the default and the maximum of timeout_s); a cancel withdraws the wait', async (name, headers, cap) => {
    const { client } = await connect({ name, version: '1' }, { headers });
    await drain(client);
    const abort = new AbortController();
    let total: number | undefined;
    const pending = client.callTool({ name: 'wait_for_event', arguments: { timeout_s: 100_000 } }, { onprogress: (p) => ((total = p.total), abort.abort()), signal: abort.signal });
    await expect(pending).rejects.toThrow();
    expect(total).toBe(cap);
    // the cancelled wait is gone: a message now stays queued for the next wait
    await waitFor(async () => (await ui('GET', '/api/state')).agent.waiting === false, 5000, 'the wait withdrawn');
    await ui('POST', '/api/agent/message', { text: `after cancel ${name}` });
    expect((await ui('GET', '/api/agent/events')).events.some((e: AgentEvent) => e.type === 'message' && e.text === `after cancel ${name}`)).toBe(true);
    expect(await ok(client, 'wait_for_event', { timeout_s: 1 })).toMatchObject({ type: 'message', text: `after cancel ${name}` });
  });

  it('a closed connection cancels its wait: an event that arrives afterwards stays queued', async () => {
    const { client, transport } = await connect();
    await drain(client);
    const pending = client.callTool({ name: 'wait_for_event', arguments: { timeout_s: 30 } }).catch((e: unknown) => e);
    await waitFor(async () => (await ui('GET', '/api/state')).agent.waiting, 5000, 'waiting');
    await transport.close();
    await pending;
    await waitFor(async () => (await ui('GET', '/api/state')).agent.waiting === false, 5000, 'not waiting');
    await ui('POST', '/api/agent/message', { text: 'after close' });
    const other = await connect();
    expect(await ok(other.client, 'wait_for_event', { timeout_s: 1 })).toMatchObject({ type: 'message', text: 'after close' });
  });

  it('list_events shows queued events in the MCP dialect without taking them', async () => {
    const { client } = await connect();
    await drain(client);
    await ui('POST', '/api/agent/message', { text: 'peek me' });
    const listed = await ok(client, 'list_events');
    expect(listed.events).toHaveLength(1);
    noClientCommands(listed.events[0].instructions);
    expect((await ok(client, 'list_events')).events).toHaveLength(1);
    await drain(client);
  });
});

describe('talking to the artist', () => {
  async function openDialog(title: string): Promise<{ id: string }> {
    return waitFor(async () => (await ui('GET', '/api/dialogs')).dialogs.find((d: { title: string }) => d.title === title), 5000, `dialog ${title}`);
  }

  it('ask_user: blocks until the artist answers in the UI (text field + Submit by default)', async () => {
    const { client } = await connect();
    const asked = ok(client, 'ask_user', { question: 'Which colour?', title: 'Colour ✨', timeout_s: 20 });
    const d = await openDialog('Colour ✨');
    const dialog = (await ui('GET', `/api/dialogs/${d.id}`)).dialog;
    expect(dialog).toMatchObject({ markdown: 'Which colour?', actions: ['Submit'], input: {} });
    await ui('POST', `/api/dialogs/${d.id}/answer`, { action: 'Submit', text: 'blue' });
    expect(await asked).toEqual({ status: 'answered', action: 'Submit', text: 'blue', dialogId: d.id });
  });

  it('ask_user with choices: buttons, no text field; cancelled by the artist → cancelled', async () => {
    const { client } = await connect();
    const asked = ok(client, 'ask_user', { question: 'Go?', choices: ['Yes', 'No'], timeout_s: 20 });
    const d = await openDialog('Question from the agent');
    expect((await ui('GET', `/api/dialogs/${d.id}`)).dialog).toMatchObject({ actions: ['Yes', 'No'], input: null });
    await ui('DELETE', `/api/dialogs/${d.id}`);
    expect(await asked).toEqual({ status: 'cancelled', dialogId: d.id });
  });

  it('ask_user timeout_s 0 → pending; the later answer arrives via wait_for_event as an answer event', async () => {
    const { client } = await connect();
    await drain(client);
    const pending = await ok(client, 'ask_user', { question: 'Later?', title: 'Later', timeout_s: 0 });
    expect(pending).toMatchObject({ status: 'pending', hint: expect.stringContaining('wait_for_event') });
    await ui('POST', `/api/dialogs/${pending.dialogId}/answer`, { action: 'Submit', text: 'now' });
    const event = await ok(client, 'wait_for_event', { timeout_s: 5 });
    expect(event).toMatchObject({ type: 'answer', dialogId: pending.dialogId, action: 'Submit', text: 'now' });
    expect(event.instructions).toContain('ask_user / show_dialog');
    noClientCommands(event.instructions);
  });

  it('show_dialog (wait:false), dialog_wait, dialog_cancel', async () => {
    const { client } = await connect();
    const shown = await ok(client, 'show_dialog', { title: 'Plan', markdown: '# Plan\n- one', actions: ['Go', 'Stop'], input: true, wait: false });
    expect(shown.dialog).toMatchObject({ title: 'Plan', state: 'open', actions: ['Go', 'Stop'], input: {} });
    expect((await ok(client, 'dialog_wait', { id: shown.dialog.id, timeout_s: 0 })).dialog.state).toBe('open');
    const waiting = ok(client, 'dialog_wait', { id: shown.dialog.id, timeout_s: 20 });
    await new Promise((r) => setTimeout(r, 100));
    await ui('POST', `/api/dialogs/${shown.dialog.id}/answer`, { action: 'Go', text: 'yes' });
    expect((await waiting).dialog).toMatchObject({ state: 'answered', answer: { action: 'Go', text: 'yes' } });
    const another = await ok(client, 'show_dialog', { title: 'Bye', markdown: '', wait: false });
    expect((await ok(client, 'dialog_cancel', { id: another.dialog.id })).dialog.state).toBe('cancelled');
    const unknown = await call(client, 'dialog_cancel', { id: 'dlg-nope' });
    expect(unknown).toMatchObject({ isError: true, structuredContent: { status: 404, hint: expect.any(String) } });
  });

  it('(Agent says) ask_user kind:"say" → a message with one "OK" (a text field only with input:true), its own default title; ask_user sends "ask" otherwise', async () => {
    const { client } = await connect();
    const said = await ok(client, 'ask_user', { question: 'The webcam is blocked: allow it, then press OK.', kind: 'say', timeout_s: 0 });
    expect((await ui('GET', `/api/dialogs/${said.dialogId}`)).dialog).toMatchObject({ kind: 'say', title: 'Message from the agent', actions: ['OK'], input: null });
    const sayInput = await ok(client, 'ask_user', { question: 'Anything off?', kind: 'say', input: true, timeout_s: 0 });
    expect((await ui('GET', `/api/dialogs/${sayInput.dialogId}`)).dialog).toMatchObject({ kind: 'say', actions: ['OK'], input: {} });
    const sayChoices = await ok(client, 'ask_user', { question: 'Done.', kind: 'say', choices: ['Open preview', 'OK'], title: 'Built', timeout_s: 0 });
    expect((await ui('GET', `/api/dialogs/${sayChoices.dialogId}`)).dialog).toMatchObject({ kind: 'say', title: 'Built', actions: ['Open preview', 'OK'], input: null });
    // input:false with one "OK" is still a question when asked with ask_user
    const asked = await ok(client, 'ask_user', { question: 'FYI?', input: false, timeout_s: 0 });
    expect((await ui('GET', `/api/dialogs/${asked.dialogId}`)).dialog).toMatchObject({ kind: 'ask', title: 'Question from the agent', actions: ['OK'], input: null });
    expect(await rpcError(client.callTool({ name: 'ask_user', arguments: { question: 'x', kind: 'tell' } }))).toMatchObject({ code: -32602, message: expect.stringContaining('"kind" must be one of') });
    expect(await rpcError(client.callTool({ name: 'show_dialog', arguments: { title: 'x', markdown: '', kind: 'Say' } }))).toMatchObject({ code: -32602, message: expect.stringContaining('"kind" must be one of') });
    for (const d of [said, sayInput, sayChoices, asked]) await ui('DELETE', `/api/dialogs/${d.dialogId}`);
  });

  it('(Agent says) show_dialog kind: sent → kept; absent → the server decides (one button, no text field → "say")', async () => {
    const { client } = await connect();
    const statement = await ok(client, 'show_dialog', { title: 'What I changed', markdown: '- the glow', wait: false });
    expect(statement.dialog).toMatchObject({ kind: 'say', actions: ['OK'] });
    const plan = await ok(client, 'show_dialog', { title: 'Plan', markdown: 'x', actions: ['Stop', 'Build it'], wait: false });
    expect(plan.dialog.kind).toBe('ask');
    const report = await ok(client, 'show_dialog', { title: 'Report', markdown: 'x', actions: ['Open preview', 'OK'], kind: 'say', wait: false });
    expect(report.dialog.kind).toBe('say');
    const confirm = await ok(client, 'show_dialog', { title: 'Ready?', markdown: 'x', kind: 'ask', wait: false });
    expect(confirm.dialog.kind).toBe('ask');
    for (const d of [statement, plan, report, confirm]) await ok(client, 'dialog_cancel', { id: d.dialog.id });
  });

  it('show_dialog waits by default and returns the answered dialog', async () => {
    const { client } = await connect();
    const shown = ok(client, 'show_dialog', { title: 'Wait for me', markdown: 'x', timeout_s: 20 });
    const d = await openDialog('Wait for me');
    await ui('POST', `/api/dialogs/${d.id}/answer`, { action: 'OK' });
    expect((await shown).dialog).toMatchObject({ id: d.id, state: 'answered' });
  });

  it('notify, set_status / clear_status (the "compile" key is halugraph\'s), log — visible in the UI state', async () => {
    const { client } = await connect();
    const n = await ok(client, 'notify', { message: 'Built ✨', level: 'success', title: 'Done' });
    expect(n.notification).toMatchObject({ message: 'Built ✨', level: 'success', title: 'Done', source: 'agent' });
    await ok(client, 'set_status', { key: 'agent', text: 'Thinking', state: 'busy', progress: 0.25 });
    let state = await ui('GET', '/api/state');
    expect(state.notifications.some((x: { message: string }) => x.message === 'Built ✨')).toBe(true);
    expect(state.statuses.find((s: { key: string }) => s.key === 'agent')).toMatchObject({ text: 'Thinking', state: 'busy', progress: 0.25 });
    expect(await ok(client, 'clear_status', { key: 'agent' })).toEqual({ removed: true });
    expect(await ok(client, 'clear_status', { key: 'agent' })).toEqual({ removed: false });
    const own = await call(client, 'set_status', { key: 'compile', text: 'x' });
    expect(own).toMatchObject({ isError: true, structuredContent: { hint: expect.stringContaining('compile_progress') } });
    const entry = await ok(client, 'log', { text: 'step one', level: 'warning' });
    expect(entry.entry).toMatchObject({ text: 'step one', level: 'warning', source: 'agent' });
    state = await ui('GET', '/api/state');
    expect(state.log.some((l: { text: string }) => l.text === 'step one')).toBe(true);
  });

  it('bad arguments are JSON-RPC errors -32602 naming the problem', async () => {
    const { client } = await connect();
    expect(await rpcError(client.callTool({ name: 'notify', arguments: { message: 'x', level: 'loud' } }))).toMatchObject({ code: -32602, message: expect.stringContaining('"level" must be one of') });
    expect(await rpcError(client.callTool({ name: 'notify', arguments: {} }))).toMatchObject({ code: -32602, message: expect.stringContaining('missing required argument "message"') });
    expect(await rpcError(client.callTool({ name: 'wait_for_event', arguments: { timeout: 5 } }))).toMatchObject({ code: -32602, message: expect.stringContaining('unknown argument "timeout"') });
    expect(await rpcError(client.callTool({ name: 'no_such_tool', arguments: {} }))).toMatchObject({ code: -32602 });
  });
});

describe('problems', () => {
  it('report_error resolves port names like the client (#N = index), list_errors, clear_errors by compile', async () => {
    const { client } = await connect();
    await ok(client, 'clear_errors');
    const a = await ok(client, 'report_error', { message: 'content is empty', graph: 'main', node: 'app', port: 'title', compile_id: '20260101-000000', code: 'empty-title' });
    expect(a.diagnostics[0]).toMatchObject({ message: 'content is empty', graph: 'main', node: 'app', port: { side: 'input', name: 'title', index: 1 }, compileId: '20260101-000000', code: 'empty-title', severity: 'error', source: 'agent' });
    const b = await ok(client, 'report_error', { message: 'second output', severity: 'warning', port: '#2', side: 'output', node_type: 'ui/button', file: 'nodes/ui/button.yaml', line: 3 });
    expect(b.diagnostics[0]).toMatchObject({ severity: 'warning', port: { side: 'output', index: 2 }, nodeType: 'ui/button', file: 'nodes/ui/button.yaml', line: 3 });
    expect((await ok(client, 'list_errors')).diagnostics).toHaveLength(2);
    expect(await ok(client, 'clear_errors', { compile_id: '20260101-000000' })).toMatchObject({ removed: 1, diagnostics: [expect.objectContaining({ message: 'second output' })] });
    expect((await ui('GET', '/api/state')).diagnostics).toHaveLength(1);
    expect((await ok(client, 'clear_errors')).removed).toBe(1);
  });
});

describe('the project', () => {
  it('project_info, list_graphs, list_nodes, get_graph (raw, resolved), get_node, validate', async () => {
    const { client } = await connect();
    const info = await ok(client, 'project_info');
    expect(info).toMatchObject({ root, url: server.url, socket: server.socket });
    expect(info.hlg.name).toBe('MCP Test ✨');
    const graphs = (await ok(client, 'list_graphs')).graphs.map((g: { name: string }) => g.name);
    expect(graphs).toEqual(expect.arrayContaining(['main', 'examples/sketch-to-app']));
    const nodes = (await ok(client, 'list_nodes')).nodes;
    expect(nodes.find((n: { name: string }) => n.name === 'ui/button')).toMatchObject({ file: expect.stringContaining('nodes/ui/button'), category: expect.any(String) });
    const main = await ok(client, 'get_graph', { name: 'main' });
    expect(main).toMatchObject({ name: 'main', file: 'graphs/main.yml', text: fs.readFileSync(path.join(root, 'graphs', 'main.yml'), 'utf8') });
    const resolved = await ok(client, 'get_graph', { name: 'examples/sketch-to-app', resolved: true });
    expect(resolved.name).toBe('examples/sketch-to-app');
    const withSketch = resolved.nodes.find((n: { attachments?: { file: string }[] }) => n.attachments?.some((a) => a.file === SKETCH));
    expect(withSketch.attachments.find((a: { file: string }) => a.file === SKETCH)).toMatchObject({ mime: 'image/png', width: expect.any(Number) });
    expect((await ok(client, 'get_node', { name: 'ui/button' })).nodeType).toBeDefined();
    expect(Array.isArray((await ok(client, 'validate')).diagnostics)).toBe(true);
    expect(Array.isArray((await ok(client, 'validate', { graph: 'main' })).diagnostics)).toBe(true);
  });

  it('edit_graphs: writes the batch, answers what the HTTP route answers, and names the operation that is wrong', async () => {
    const { client } = await connect();
    const ops = [
      { op: 'create_graph', graph: 'mcp/edit' },
      { op: 'add_node', graph: 'mcp/edit', node: { id: 'knob', type: 'ui/knob', action: 'Volume' } },
    ];
    expect(await ok(client, 'edit_graphs', { summary: 'A knob', ops })).toEqual({ changes: [{ graph: 'mcp/edit', event: 'add', added: ['knob'], changed: [], removed: [] }], diagnostics: [] });
    expect(fs.readFileSync(path.join(root, 'graphs', 'mcp', 'edit.yml'), 'utf8')).toContain('id: knob');
    const refusal = await call(client, 'edit_graphs', { ops });
    expect(refusal).toMatchObject({ isError: true, structuredContent: { status: 400, error: 'op 1 (create_graph): there is already a graph "mcp/edit"' } });
    const http = await fetch(new URL('/api/graphs/edit', server.url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ops }) });
    const answer = (await http.json()) as { error: string; hint?: string };
    expect({ error: answer.error, hint: answer.hint }).toEqual({ error: refusal.structuredContent!.error, hint: refusal.structuredContent!.hint });
    expect(await rpcError(client.callTool({ name: 'edit_graphs', arguments: { ops: ['x'] } }))).toMatchObject({ code: -32602, message: expect.stringContaining('"ops[0]" must be an object') });
    await ok(client, 'edit_graphs', { ops: [{ op: 'delete_graph', graph: 'mcp/edit' }] });
  });

  it('unknown and invalid names are isError results with a hint', async () => {
    const { client } = await connect();
    expect(await call(client, 'get_graph', { name: 'nope' })).toMatchObject({ isError: true, structuredContent: { status: 404, hint: expect.any(String) } });
    expect(await call(client, 'get_graph', { name: '../etc/passwd' })).toMatchObject({ isError: true, structuredContent: { status: 400 } });
    expect(await call(client, 'get_node', { name: 'no/such' })).toMatchObject({ isError: true, structuredContent: { status: 404, hint: expect.stringContaining('list_nodes') } });
    expect(await call(client, 'get_graph', { name: 'main', compile_id: '20200101-000000' })).toMatchObject({ isError: true, structuredContent: { status: 404 } });
  });

  it('get_attachment: the seeded sketch as MCP image content (the bytes), the WAV as facts + path', async () => {
    const { client } = await connect();
    const r = await call(client, 'get_attachment', { file: SKETCH });
    expect(r.isError).toBeFalsy();
    const image = r.content.find((c) => c.type === 'image');
    expect(image).toMatchObject({ mimeType: 'image/png' });
    expect(Buffer.from(image!.data!, 'base64').equals(fs.readFileSync(path.join(root, SKETCH)))).toBe(true);
    expect(r.structuredContent).toMatchObject({ file: SKETCH, path: SKETCH, mime: 'image/png', kind: 'sketch', shown: true, width: expect.any(Number), height: expect.any(Number) });
    const bare = await ok(client, 'get_attachment', { file: path.posix.basename(SKETCH) });
    expect(bare.shown).toBe(true);
    const wav = await call(client, 'get_attachment', { file: CHIME });
    expect(wav.content.some((c) => c.type === 'image')).toBe(false);
    expect(wav.structuredContent).toMatchObject({ file: CHIME, path: CHIME, mime: 'audio/wav', kind: 'audio', shown: false, reason: expect.stringContaining('not a PNG'), hint: expect.stringContaining(CHIME) });
  });

  it('get_attachment refuses anything that is not a content-address path (without touching the disk), and unknown files', async () => {
    const { client } = await connect();
    for (const file of ['../../etc/passwd', 'assets/../.hlg', '/etc/passwd', 'assets/README.md', 'assets/sub/0123456789abcdef-x.png', 'C:\\Windows\\win.ini', 'assets/0123456789ABCDEF-x.png']) {
      expect(await call(client, 'get_attachment', { file }), file).toMatchObject({ isError: true, structuredContent: { status: 400, hint: expect.stringContaining('get_graph') } });
    }
    expect(await call(client, 'get_attachment', { file: 'assets/0123456789abcdef-missing.png' })).toMatchObject({ isError: true, structuredContent: { status: 404 } });
    expect(await call(client, 'get_attachment', { file: SKETCH, compile_id: '../x' })).toMatchObject({ isError: true, structuredContent: { status: 404 } });
  });

  it('get_attachment: a PNG over 4 MB is described, not shown', async () => {
    const { client } = await connect();
    const big = 'assets/00000000000000aa-big.png';
    const png = Buffer.from(fs.readFileSync(path.join(root, SKETCH)));
    await fsp.writeFile(path.join(root, big), Buffer.concat([png, Buffer.alloc(4 * 1024 * 1024)]));
    const r = await call(client, 'get_attachment', { file: big });
    expect(r.content.some((c) => c.type === 'image')).toBe(false);
    expect(r.structuredContent).toMatchObject({ mime: 'image/png', shown: false, reason: expect.stringContaining('too large') });
    await fsp.rm(path.join(root, big));
  });

  it.skipIf(WIN)('POSIX: a symlink posing as an attachment is never followed (Windows counterpart below)', async () => {
    const { client } = await connect();
    const link = path.join(root, 'assets', '00000000000000bb-link.png');
    await fsp.symlink(path.join(root, SKETCH), link);
    try {
      expect(await call(client, 'get_attachment', { file: 'assets/00000000000000bb-link.png' })).toMatchObject({ isError: true, structuredContent: { status: 404 } });
    } finally {
      await fsp.rm(link);
    }
  });

  it('every platform: a folder posing as an attachment is not a file (404)', async () => {
    const { client } = await connect();
    const dir = path.join(root, 'assets', '00000000000000cc-folder.png');
    await fsp.mkdir(dir);
    try {
      expect(await call(client, 'get_attachment', { file: 'assets/00000000000000cc-folder.png' })).toMatchObject({ isError: true, structuredContent: { status: 404 } });
    } finally {
      await fsp.rm(dir, { recursive: true });
    }
  });
});

describe('a compile driven over MCP', () => {
  it('compile event → compile_start → progress → snapshot + attachment → done (failed without a build, then succeeded)', async () => {
    const { client } = await connect({ name: 'claude-code', version: '2' }, { headers: { [MCP_ENV_HEADER]: JSON.stringify({ autoBackgroundMs: '0' }) } });
    await ok(client, 'hello');
    await drain(client);
    const requested = (await ui('POST', '/api/compile', { graph: 'examples/sketch-to-app' })).compile;
    const event = await ok(client, 'wait_for_event', { timeout_s: 10 });
    expect(event).toMatchObject({ type: 'compile', compileId: requested.id, graph: 'examples/sketch-to-app' });
    expect(event.instructions).toContain(`compile_start {"id":"${requested.id}"}`);
    expect(event.instructions).toContain(`get_attachment {"file":"<its file>","compile_id":"${requested.id}"}`);
    noClientCommands(event.instructions);
    expect((await ok(client, 'compile_start', { id: requested.id })).compile.state).toBe('running');
    await ok(client, 'compile_progress', { id: requested.id, text: 'Generating modules', progress: 0.5 });
    expect((await ui('GET', '/api/state')).statuses.find((s: { key: string }) => s.key === 'compile')).toMatchObject({ text: 'Generating modules', progress: 0.5 });
    const snapshot = await ok(client, 'get_graph', { name: 'examples/sketch-to-app', compile_id: requested.id });
    expect(snapshot.nodes.length).toBeGreaterThan(0);
    const img = await call(client, 'get_attachment', { file: SKETCH, compile_id: requested.id });
    expect(img.structuredContent).toMatchObject({ path: `agents/compiles/${requested.id}/input/${SKETCH}`, shown: true });
    expect(img.content.some((c) => c.type === 'image')).toBe(true);
    const early = await call(client, 'compile_done', { id: requested.id, summary: 'x' });
    expect(early).toMatchObject({ isError: true, structuredContent: { status: 400 } });
    const build = path.join(root, 'agents', 'compiles', 'build', requested.id);
    await fsp.mkdir(build, { recursive: true });
    await fsp.writeFile(path.join(build, 'index.html'), '<!doctype html><title>bell</title>');
    const done = await ok(client, 'compile_done', { id: requested.id, summary: 'A bell ✨' });
    expect(done.compile).toMatchObject({ state: 'succeeded', summary: 'A bell ✨' });
    const state = await ui('GET', '/api/state');
    expect(state.notifications.some((n: { message: string }) => n.message.includes('A bell ✨'))).toBe(true);
    expect(state.statuses.some((s: { key: string }) => s.key === 'compile')).toBe(false);
    expect((await ok(client, 'list_compiles')).compiles[0]).toMatchObject({ id: requested.id, state: 'succeeded' });
  });

  it('compile errors carry hints in MCP terms (unknown compile, a finished compile) — never the command-line client', async () => {
    const { client } = await connect();
    const unknown = await call(client, 'compile_start', { id: '20200101-000000' });
    expect(unknown.isError).toBe(true);
    expect(unknown.structuredContent).toMatchObject({ status: 404, hint: expect.stringContaining('list_compiles') });
    noClientCommands(JSON.stringify(unknown.structuredContent));
    const req = await ui('POST', '/api/compile', { graph: 'main' });
    const id = req.compile.id as string;
    await ok(client, 'compile_start', { id });
    await ok(client, 'compile_done', { id, failed: true, summary: 'nope' });
    const again = await call(client, 'compile_progress', { id, text: 'late' });
    expect(again.isError).toBe(true);
    expect(again.structuredContent).toMatchObject({ status: 409, hint: expect.stringContaining('wait_for_event') });
    noClientCommands(JSON.stringify(again.structuredContent));
    await drain(client);
  });

  it('a cancelled compile: the cancel event in the MCP dialect; compile_done --failed works on a running compile', async () => {
    const { client } = await connect();
    await drain(client);
    const c = (await ui('POST', '/api/compile', { graph: 'main' })).compile;
    await waitFor(async () => (await ok(client, 'list_events')).events.some((e: AgentEvent) => e.type === 'compile'), 10_000, 'compile event');
    await ui('POST', '/api/compile/cancel', { id: c.id });
    const event = await ok(client, 'wait_for_event', { timeout_s: 5 });
    expect(event).toMatchObject({ type: 'cancel', compileId: c.id });
    expect(event.instructions).toContain('Do not call compile_done');
    noClientCommands(event.instructions);
    const d = (await ui('POST', '/api/compile', { graph: 'main' })).compile;
    await waitFor(async () => (await ok(client, 'list_events')).events.some((e: AgentEvent) => e.type === 'compile'), 10_000, 'compile event');
    await drain(client);
    await ok(client, 'compile_start', { id: d.id });
    expect((await ok(client, 'compile_done', { id: d.id, failed: true, summary: 'no' })).compile.state).toBe('failed');
  });
});

describe('compile updates over MCP (spec §6.4): log lines carry the compile the agent works on', () => {
  const update = async (client: Client, text = 'Read main: 4 nodes; reviewing it next'): Promise<string | undefined> => {
    const r = await ok(client, 'log', { text });
    expect(r.entry).toMatchObject({ source: 'agent', text });
    return r.entry.compileId as string | undefined;
  };

  it('wait_for_event hands over the compile → log carries it (before compile_start too); compile_start → still; a poll ends it', async () => {
    const { client } = await connect({ name: 'claude-code', version: '2' });
    await ok(client, 'hello');
    await drain(client);
    expect(await update(client)).toBeUndefined();
    const { id } = (await ui('POST', '/api/compile', { graph: 'main' })).compile as { id: string };
    expect(await ok(client, 'wait_for_event', { timeout_s: 10 })).toMatchObject({ type: 'compile', compileId: id });
    expect(await update(client, 'Read main: 4 nodes; reviewing it next')).toBe(id);
    await ok(client, 'compile_start', { id });
    expect(await update(client, 'Reviewed it: no problems; planning next')).toBe(id);
    const state = await ui('GET', '/api/state');
    const lines = (state.log as { text: string; source: string; compileId?: string }[]).filter((l) => l.compileId === id);
    expect(lines.map((l) => [l.source, l.text])).toEqual([
      ['server', `Compile ${id} of main requested`],
      ['agent', 'Read main: 4 nodes; reviewing it next'],
      ['agent', 'Reviewed it: no problems; planning next'],
    ]);
    expect((await ok(client, 'wait_for_event', { timeout_s: 0 })).type).toBe('timeout');
    expect(await update(client)).toBeUndefined();
    expect((await ok(client, 'compile_progress', { id, text: 'Planning', progress: 0.25 })).compile.state).toBe('running');
    expect(await update(client)).toBe(id); // compile_progress ties it again (an agent resuming)
    await ok(client, 'compile_done', { id, failed: true, summary: 'test over' });
    expect(await update(client)).toBeUndefined(); // the compile ended: an ordinary line
    await drain(client);
    expect(await update(client)).toBeUndefined();
  });

  it('across transports: an HTTP compile start ties the MCP agent’s log, and an MCP compile_progress the HTTP log', async () => {
    const { client } = await connect();
    await drain(client);
    const a = (await ui('POST', '/api/compile', { graph: 'main' })).compile.id as string;
    const b = (await ui('POST', '/api/compile', { graph: 'main' })).compile.id as string;
    const queued = async () => (await ok(client, 'list_events')).events.filter((e: AgentEvent) => e.type === 'compile' && [a, b].includes(e.compileId)).length === 2;
    await waitFor(queued, 10_000, 'both compile events'); // prepared (a seeded app is copied first)
    await drain(client);
    await ui('POST', '/api/compile/start', { id: a });
    expect(await update(client)).toBe(a);
    await ok(client, 'compile_progress', { id: b, text: 'Planning', progress: 0.25 });
    expect((await ui('POST', '/api/agent/log', { text: 'Planned 3 nodes — 1 reused; writing them next' })).entry.compileId).toBe(b);
    for (const id of [a, b]) await ok(client, 'compile_done', { id, failed: true, summary: 'test over' });
    await drain(client);
    expect(await update(client)).toBeUndefined();
  });
});

describe('(background tasks) task_* over a real session (spec §6.6; own server)', () => {
  it('a worker reports on the lead’s connection while the lead’s wait_for_event blocks: neither ends nor supersedes it; blocked wakes it', async () => {
    const s = await startOn(path.join(base, 'tasks ✨'));
    const { client } = await connect({ name: 'claude-code', version: '2' }, { target: agentTarget(s) });
    await ui('POST', '/api/compile', {}, s);
    const event = await ok(client, 'wait_for_event', { timeout_s: 10 });
    expect(event.type).toBe('compile');
    const id = event.compileId as string;
    expect(event.instructions).toContain(`task_start {"title":"Compile main","compile_id":"${id}"}`);
    const started = await ok(client, 'task_start', { title: 'Compile main', compile_id: id });
    expect(started.task).toMatchObject({ compileId: id, state: 'running', kind: 'worker' });
    noClientCommands(started.instructions);
    const taskId = started.task.id as string;

    let ended = false;
    const waiting = ok(client, 'wait_for_event', { timeout_s: 20 }).finally(() => (ended = true));
    await waitFor(() => s.bridge.waiting === 1, 5000, 'the lead’s wait');
    const brief = await ok(client, 'task_show', { id: taskId });
    expect(brief.instructions).toContain(`Build compile ${id} of graph "main".`);
    noClientCommands(brief.instructions);
    expect((await ok(client, 'task_update', { id: taskId, text: 'Read main; planning next', progress: 0.1 })).task).toMatchObject({ text: 'Read main; planning next', progress: 0.1 });
    expect((await ok(client, 'task_show')).tasks).toHaveLength(1);
    expect(s.bridge.waiting).toBe(1);
    expect(ended).toBe(false);
    expect(s.compiles.get(id)!.progress).toEqual({ text: 'Read main; planning next', value: 0.1 });

    await ok(client, 'task_update', { id: taskId, text: 'Pink or green?', state: 'blocked' });
    const blocked = await waiting;
    expect(blocked).toMatchObject({ type: 'task', taskId, state: 'blocked', text: 'Pink or green?', compileId: id });
    noClientCommands(blocked.instructions);

    // refusals in MCP terms
    const refused = await call(client, 'task_update', { id: taskId, text: 'x', state: 'done' });
    expect(refused).toMatchObject({ isError: true, structuredContent: { status: 409, error: `task ${taskId} builds compile ${id}`, hint: `Finish it with compile_done for ${id} (failed when it cannot be built); the task ends with it.` } });
    await ok(client, 'compile_done', { id, failed: true, summary: 'no build' });
    expect(await ok(client, 'wait_for_event', { timeout_s: 5 })).toMatchObject({ type: 'task', taskId, state: 'failed', text: 'no build' });
    await client.close();
  });
});

describe('resources', () => {
  it('list, templates and read of every kind; missing → -32002, foreign → -32602', async () => {
    const { client, transport } = await connect();
    const { resources } = await client.listResources();
    const uris = resources.map((r) => r.uri);
    expect(uris).toEqual(expect.arrayContaining(['halugraph://project', 'halugraph://graph/main', 'halugraph://graph/examples%2Fsketch-to-app', 'halugraph://node/ui%2Fbutton', 'halugraph://attachment/3cc0cd5b86f24ceb-tap-the-bell.sketch.png']));
    expect((await client.listResourceTemplates()).resourceTemplates.map((t) => t.uriTemplate)).toEqual([
      'halugraph://graph/{name}',
      'halugraph://graph/{name}/resolved',
      'halugraph://node/{name}',
      'halugraph://compile/{id}',
      'halugraph://attachment/{file}',
    ]);
    const project = await client.readResource({ uri: 'halugraph://project' });
    expect(JSON.parse((project.contents[0] as { text: string }).text)).toMatchObject({ root });
    const main = await client.readResource({ uri: 'halugraph://graph/main' });
    expect(main.contents[0]).toMatchObject({ mimeType: 'application/yaml', text: fs.readFileSync(path.join(root, 'graphs', 'main.yml'), 'utf8') });
    for (const uri of ['halugraph://graph/examples%2Fsketch-to-app/resolved', 'halugraph://graph/examples/sketch-to-app/resolved']) {
      const resolved = await client.readResource({ uri });
      expect(JSON.parse((resolved.contents[0] as { text: string }).text).name, uri).toBe('examples/sketch-to-app');
    }
    const node = await client.readResource({ uri: 'halugraph://node/ui/button' });
    expect((node.contents[0] as { text: string }).text).toBe(fs.readFileSync(path.join(root, 'nodes', 'ui', 'button.yaml'), 'utf8'));
    const sketch = await client.readResource({ uri: 'halugraph://attachment/3cc0cd5b86f24ceb-tap-the-bell.sketch.png' });
    expect(sketch.contents[0]).toMatchObject({ mimeType: 'image/png' });
    expect(Buffer.from((sketch.contents[0] as { blob: string }).blob, 'base64').equals(fs.readFileSync(path.join(root, SKETCH)))).toBe(true);
    const wav = await client.readResource({ uri: `halugraph://attachment/${encodeURIComponent(CHIME)}` });
    expect(JSON.parse((wav.contents[0] as { text: string }).text)).toMatchObject({ mime: 'audio/wav', kind: 'audio' });
    const compiles = (await ui('GET', '/api/compiles')).compiles;
    if (compiles.length) {
      const rec = await client.readResource({ uri: `halugraph://compile/${compiles[0].id}` });
      expect(JSON.parse((rec.contents[0] as { text: string }).text)).toMatchObject({ id: compiles[0].id });
    }
    // the SDK recognises -32002 + data.uri as ResourceNotFoundError (it reports the 2026 code); the wire carries -32002
    for (const uri of ['halugraph://graph/nope', 'halugraph://compile/20200101-000000', 'halugraph://node/no%2Fsuch', 'halugraph://attachment/0123456789abcdef-gone.png']) {
      expect(await rpcError(client.readResource({ uri })), uri).toBeInstanceOf(ResourceNotFoundError);
      const wire = transport.received.map((l) => JSON.parse(l)).filter((m) => m.error?.data?.uri === uri);
      expect(wire.at(-1)?.error.code, uri).toBe(-32002);
    }
    expect(await rpcError(client.readResource({ uri: 'file:///etc/passwd' }))).toMatchObject({ code: -32602 });
    expect(await rpcError(client.readResource({ uri: 'halugraph://graph/..%2F..%2Fetc' }))).toMatchObject({ code: -32602 });
  });

  it('subscriptions: an external edit, an API write and a new graph file notify; unsubscribe stops it', async () => {
    const { client } = await connect();
    const updated: string[] = [];
    let listChanged = 0;
    client.setNotificationHandler('notifications/resources/updated', (n) => void updated.push(n.params.uri));
    client.setNotificationHandler('notifications/resources/list_changed', () => void listChanged++);
    await client.subscribeResource({ uri: 'halugraph://graph/main' });
    await client.subscribeResource({ uri: 'halugraph://graph/examples/synth' }); // unencoded spelling
    await client.subscribeResource({ uri: 'halugraph://graph/main/resolved' });
    await client.subscribeResource({ uri: 'halugraph://project' });
    expect(await rpcError(client.subscribeResource({ uri: 'https://example.com/' }))).toMatchObject({ code: -32602 });

    // an external edit (the watcher)
    const mainFile = path.join(root, 'graphs', 'main.yml');
    await fsp.writeFile(mainFile, (await fsp.readFile(mainFile, 'utf8')).replace('Main graph', 'Main graph (edited)'));
    await waitFor(() => updated.includes('halugraph://graph/main') && updated.includes('halugraph://graph/main/resolved'), 15_000, 'main updated');
    // an API write (the store)
    const synth = await ui('GET', '/api/graph?name=examples%2Fsynth');
    await ui('PUT', '/api/graph?name=examples%2Fsynth', { text: synth.text.replace(/^description: .*$/m, 'description: edited ✨') });
    await waitFor(() => updated.includes('halugraph://graph/examples/synth'), 15_000, 'synth updated (subscribed unencoded)');
    // a new graph file → list_changed
    const before = listChanged;
    await fsp.writeFile(path.join(root, 'graphs', 'brand-new.yml'), 'description: new\nnodes: []\n');
    await waitFor(() => listChanged > before, 15_000, 'list_changed');
    // .hlg → the project resource
    await ui('POST', '/api/save', { hlg: { description: 'changed by the test ✨' }, message: 'test: .hlg' });
    await waitFor(() => updated.includes('halugraph://project'), 15_000, 'project updated');
    // unsubscribe: no more updates for main (barrier: a subscribed resource changing later)
    await client.unsubscribeResource({ uri: 'halugraph://graph/main' });
    await client.unsubscribeResource({ uri: 'halugraph://graph/main/resolved' });
    updated.length = 0;
    await fsp.writeFile(mainFile, (await fsp.readFile(mainFile, 'utf8')).replace('(edited)', '(edited twice)'));
    await new Promise((r) => setTimeout(r, 300));
    await ui('PUT', '/api/graph?name=examples%2Fsynth', { text: synth.text });
    await waitFor(() => updated.includes('halugraph://graph/examples/synth'), 15_000, 'barrier');
    await new Promise((r) => setTimeout(r, 300));
    expect(updated).not.toContain('halugraph://graph/main');
    await fsp.rm(path.join(root, 'graphs', 'brand-new.yml'));
  });

  it('a compile request notifies list_changed and the subscribed compile record', async () => {
    const { client } = await connect();
    await drain(client);
    let listChanged = 0;
    const updated: string[] = [];
    client.setNotificationHandler('notifications/resources/list_changed', () => void listChanged++);
    client.setNotificationHandler('notifications/resources/updated', (n) => void updated.push(n.params.uri));
    const c = (await ui('POST', '/api/compile', { graph: 'main' })).compile;
    await waitFor(() => listChanged > 0, 10_000, 'list_changed');
    await client.subscribeResource({ uri: `halugraph://compile/${c.id}` });
    await ui('POST', '/api/compile/cancel', { id: c.id });
    await waitFor(() => updated.includes(`halugraph://compile/${c.id}`), 10_000, 'compile updated');
    await drain(client);
  });
});

describe('prompts and logging', () => {
  it('prompts/list and prompts/get (compile, review)', async () => {
    const { client } = await connect();
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name)).toEqual(['compile', 'review']);
    const compile = await client.getPrompt({ name: 'compile', arguments: {} });
    expect((compile.messages[0].content as { text: string }).text).toContain('wait_for_event');
    expect((compile.messages[0].content as { text: string }).text).toContain('process/compile.md');
    const unknown = await client.getPrompt({ name: 'compile', arguments: { compile_id: '20200101-000000' } });
    expect((unknown.messages[0].content as { text: string }).text).toContain('There is no compile 20200101-000000');
    const review = await client.getPrompt({ name: 'review', arguments: { graph: 'examples/synth' } });
    const text = (review.messages[0].content as { text: string }).text;
    expect(text).toContain('process/review.md');
    expect(text).toContain('get_graph {"name":"examples/synth","resolved":true}');
    noClientCommands(text);
    expect(await rpcError(client.getPrompt({ name: 'nope', arguments: {} }))).toMatchObject({ code: -32602 });
  });

  it('logging/setLevel: server log lines arrive as notifications/message', async () => {
    const { client } = await connect();
    const messages: { level: string; data: unknown }[] = [];
    client.setNotificationHandler('notifications/message', (n) => void messages.push(n.params as { level: string; data: unknown }));
    await client.setLoggingLevel('info');
    await ui('POST', '/api/agent/message', { text: 'not a server line' });
    const c = (await ui('POST', '/api/compile', { graph: 'main' })).compile;
    await waitFor(() => messages.some((m) => String(m.data).includes(`Compile ${c.id}`)), 10_000, 'log line');
    expect(messages.every((m) => !String(m.data).includes('not a server line'))).toBe(true);
    await ui('POST', '/api/compile/cancel', { id: c.id });
    await drain(client);
  });
});

describe('security and listeners', () => {
  it('TCP with this machine\'s Host and no Origin: upgraded (an agent may use TCP)', async () => {
    const { client } = await connect({ name: 'tcp-client', version: '1' }, { target: tcpTarget(), headers: { host: new URL(server.url).host } });
    expect((await ok(client, 'project_info')).root).toBe(root);
  });

  it('TCP: a foreign Origin or Host → 403 with a JSON reason, never upgraded', async () => {
    const host = new URL(server.url).host;
    const cases: Record<string, string>[] = [{ host, origin: 'https://evil.example' }, { host: 'evil.example' }, { host: `attacker.test:${new URL(server.url).port}`, origin: `http://${host}` }];
    for (const headers of cases) {
      const r = await openUpgrade(tcpTarget(), headers);
      expect(r.upgraded, JSON.stringify(headers)).toBe(false);
      if (!r.upgraded) {
        expect(r.status).toBe(403);
        expect(JSON.parse(r.body)).toMatchObject({ error: expect.stringContaining('forbidden'), hint: expect.any(String) });
      }
    }
  });

  it('a browser-shaped upgrade is refused on TCP and on the agent socket: any Origin (even the UI\'s own) or Fetch Metadata → 403', async () => {
    const host = new URL(server.url).host;
    const own = new URL(server.url).origin;
    const cases: Record<string, string>[] = [{ host, origin: own }, { host, 'sec-fetch-mode': 'websocket' }, { host, 'sec-fetch-site': 'same-origin' }, { host, 'sec-fetch-dest': 'empty' }];
    for (const target of [tcpTarget(), agentTarget()]) {
      for (const headers of cases) {
        const r = await openUpgrade(target, headers);
        const label = `${JSON.stringify(target)} ${JSON.stringify(headers)}`;
        expect(r.upgraded, label).toBe(false);
        if (!r.upgraded) {
          expect(r.status, label).toBe(403);
          expect(JSON.parse(r.body), label).toMatchObject({ error: expect.stringContaining('browser'), hint: expect.stringContaining('halugraph-mcp.mjs') });
          for (const file of ['.mcp.json', '.codex/config.toml', 'opencode.json']) expect(JSON.parse(r.body).hint, `${label} ${file}`).toContain(file);
        }
      }
    }
    expect(server.mcp.sessions).toHaveLength(0);
  });

  it('the preview listener has no /mcp', async () => {
    const preview = new URL(server.previewBaseUrl);
    const r = await openUpgrade({ host: preview.hostname, port: Number(preview.port) }, { host: preview.host });
    expect(r.upgraded).toBe(false);
    if (!r.upgraded) expect(r.status).toBe(404);
  });

  it('refusals: another Upgrade protocol → 400, POST → 405, other paths on the agent socket → 404', async () => {
    const ws = await openUpgrade(agentTarget(), { upgrade: 'websocket' });
    expect(ws.upgraded ? 101 : ws.status).toBe(400);
    const post = await openUpgrade(agentTarget(), {}, { method: 'POST' });
    expect(post.upgraded ? 101 : post.status).toBe(405);
    const other = await openUpgrade(agentTarget(), {}, { path: '/ws' });
    expect(other.upgraded ? 101 : other.status).toBe(404);
  });

  it('a plain GET /mcp (no upgrade) explains the endpoint: 426 + Upgrade header, on TCP and on the agent socket', async () => {
    const tcp = await fetch(`${server.url}mcp`);
    expect(tcp.status).toBe(426);
    expect(tcp.headers.get('upgrade')).toBe(MCP_UPGRADE_PROTOCOL);
    const hint = (await tcp.json()).hint as string;
    expect(hint).toContain('halugraph-mcp.mjs');
    for (const file of ['.mcp.json', '.codex/config.toml', 'opencode.json']) expect(hint, file).toContain(file); // *(OpenCode)* who starts the relay
    const viaSocket = await new Promise<number>((resolve, reject) => {
      http.get({ ...agentTarget(), path: MCP_PATH, headers: { 'x-halugraph-client': 'agent' } }, (res) => (res.resume(), resolve(res.statusCode ?? 0))).on('error', reject);
    });
    expect(viaSocket).toBe(426);
  });

  it('the UI WebSocket /ws still works next to /mcp', async () => {
    const ws = new WebSocket(`${server.url.replace('http', 'ws')}ws`);
    const first = await new Promise<string>((resolve, reject) => {
      ws.once('message', (d) => resolve(String(d)));
      ws.once('error', reject);
    });
    expect(JSON.parse(first).type).toBe('state');
    ws.close();
  });
});

describe('presence, shutdown and restart (own servers)', () => {
  it('a health check (initialize, tools/list, close) never shows an agent; hello does, until the pipe closes', async () => {
    const s = await startOn(path.join(base, 'presence ✨'));
    const target = { socketPath: s.socket! };
    const changes: boolean[] = [];
    s.bridge.on('change', () => changes.push(s.bridge.presence().connected));
    const check = new UpgradeTransport(target);
    const health = new Client({ name: 'claude-code', version: '2.1.286' });
    await health.connect(check);
    await health.listTools();
    await health.listPrompts();
    await health.listResources();
    await health.close();
    await new Promise((r) => setTimeout(r, 100));
    expect(s.bridge.presence()).toMatchObject({ connected: false, waiting: false });
    expect(s.bridge.presence().transport).toBeUndefined();
    expect(changes.every((c) => c === false)).toBe(true);

    const t = new UpgradeTransport(target);
    const agent = new Client({ name: 'codex-mcp-client', version: '0.159.3' });
    await agent.connect(t);
    await agent.callTool({ name: 'hello', arguments: {} });
    expect(s.bridge.presence()).toMatchObject({ connected: true, name: 'Codex', transport: 'mcp' });
    await agent.close();
    await waitFor(() => s.mcp.sessions.length === 0, 5000, 'session closed');
    // its last pipe closed: the agent quit — disconnected at once, although its hello was just now (§6.5)
    expect(s.bridge.presence()).toMatchObject({ connected: false, waiting: false, name: 'Codex', transport: 'mcp' });
    expect(changes[changes.length - 1]).toBe(false);
  });

  it('server shutdown answers a blocked wait_for_event with the shutdown event, then closes the pipe — within the 3 s budget', async () => {
    const s = await startOn(path.join(base, 'shutdown ✨'));
    const t = new UpgradeTransport({ socketPath: s.socket! });
    const client = new Client({ name: 'claude-code', version: '2' });
    await client.connect(t);
    const closed = new Promise<void>((resolve) => {
      const prev = t.onclose;
      t.onclose = () => {
        prev?.();
        resolve();
      };
    });
    await client.callTool({ name: 'hello', arguments: {} });
    const waiting = client.callTool({ name: 'wait_for_event', arguments: { timeout_s: 60 } }) as Promise<ToolResultShape>;
    await waitFor(() => s.bridge.presence().waiting, 5000, 'waiting');
    const started = performance.now();
    await s.close();
    const took = performance.now() - started;
    const result = await waiting;
    expect(result.structuredContent).toMatchObject({ type: 'shutdown' });
    expect(result.structuredContent!.instructions).toContain('do not call wait_for_event again');
    await closed;
    expect(took).toBeLessThan(3000);
  });

  it('at most maxSessions MCP connections: one more → 503 with a hint (the relay retries); closing one makes room', async () => {
    const s = await startOn(path.join(base, 'sessions ✨'), { mcp: { progressIntervalMs: 100, maxSessions: 2 } });
    const target = { socketPath: s.socket! };
    const a = await openUpgrade(target);
    const b = await openUpgrade(target);
    expect([a.upgraded, b.upgraded]).toEqual([true, true]);
    const c = await openUpgrade(target);
    expect(c.upgraded).toBe(false);
    if (!c.upgraded) {
      expect(c.status).toBe(503);
      expect(JSON.parse(c.body)).toMatchObject({ error: expect.stringContaining('too many MCP connections'), hint: expect.any(String) });
    }
    if (a.upgraded) a.socket.destroy();
    await waitFor(() => s.mcp.sessions.length === 1, 5000, 'a session closed');
    const d = await openUpgrade(target);
    expect(d.upgraded).toBe(true);
    for (const r of [b, d]) if (r.upgraded) r.socket.destroy();
  });

  it('(OpenCode) the official client as "opencode": placeholder prompt fetches connect nothing; wait_for_event without hello names the agent "OpenCode"', async () => {
    const s = await startOn(path.join(base, 'opencode ✨'));
    const client = new Client({ name: 'opencode', version: '1.18.34' });
    clients.push(client);
    await client.connect(new UpgradeTransport({ socketPath: s.socket! }, { [MCP_ENV_HEADER]: JSON.stringify({ toolTimeoutSec: '600' }) }));
    await client.listTools();
    expect((await client.listPrompts()).prompts.map((p) => p.name)).toEqual(['compile', 'review']);
    const compile = await client.getPrompt({ name: 'compile', arguments: { compile_id: '$1' } });
    expect((compile.messages[0].content as { text: string }).text.split('\n')[0]).toBe('Work on compile "$1" (empty quotes: the next compile event).');
    const review = await client.getPrompt({ name: 'review', arguments: { graph: '$1' } });
    expect((review.messages[0].content as { text: string }).text.split('\n')[0]).toBe('Review graph "$1" (empty quotes: the main graph, "main").');
    expect(s.bridge.presence()).toMatchObject({ connected: false, waiting: false });
    const r = (await client.callTool({ name: 'wait_for_event', arguments: { timeout_s: 0 } })) as ToolResultShape;
    expect(r.structuredContent).toMatchObject({ type: 'timeout' });
    expect((await ui('GET', '/api/state', undefined, s)).agent).toMatchObject({ connected: true, name: 'OpenCode', transport: 'mcp' });
    await client.close();
  });

  it('restart: the same project after a stop serves a fresh session (a new connection, nothing carried over)', async () => {
    const dir = path.join(base, 'restart ✨');
    const first = await startOn(dir);
    const c1 = new Client({ name: 'test', version: '1' });
    await c1.connect(new UpgradeTransport({ socketPath: first.socket! }));
    await c1.callTool({ name: 'hello', arguments: { name: 'Before' } });
    await first.close();
    const second = await startOn(dir);
    const c2 = new Client({ name: 'test', version: '1' });
    await c2.connect(new UpgradeTransport({ socketPath: second.socket! }));
    expect(second.bridge.presence()).toMatchObject({ connected: false });
    const r = (await c2.callTool({ name: 'wait_for_event', arguments: { timeout_s: 0 } })) as ToolResultShape;
    expect(r.structuredContent).toMatchObject({ type: 'timeout' });
    expect(second.bridge.presence()).toMatchObject({ connected: true, transport: 'mcp' }); // a wait stands in for hello (§6.4)
    await c2.close();
  });
});

describe('(agent compiles) compile_request over a real session (spec §5.6, §6.5; own servers)', () => {
  const NO_TURN = "you can request a compile only while you handle the artist's message that asks for one";

  it('wait_for_event (a typed message) → compile_request → the answer at once, in the MCP dialect → wait_for_event returns its compile event', async () => {
    const s = await startOn(path.join(base, 'request ✨'));
    const { client } = await connect({ name: 'claude-code', version: '2' }, { target: agentTarget(s) });
    await ok(client, 'hello');
    await ui('POST', '/api/agent/message', { text: 'make the title pink and compile' }, s);
    const message = await ok(client, 'wait_for_event', { timeout_s: 5 });
    expect(message).toMatchObject({ type: 'message', text: 'make the title pink and compile' });
    expect(message.instructions).toContain('compile_request {"reason":"<what you changed, in a few words>"}');
    noClientCommands(message.instructions);
    const answer = await ok(client, 'compile_request', { reason: 'Made the title pink' });
    expect(answer.compile).toMatchObject({ graph: 'main', state: 'queued', requestedBy: 'agent', requestReason: 'Made the title pink', requestMessage: 'make the title pink and compile' });
    expect(answer.instructions).toContain(`Compile ${answer.compile.id} of "main" is queued.`);
    expect(answer.instructions).toContain('call wait_for_event');
    noClientCommands(answer.instructions);
    expect(answer).not.toHaveProperty('replaced');
    const event = await ok(client, 'wait_for_event', { timeout_s: 5 });
    expect(event).toMatchObject({ type: 'compile', compileId: answer.compile.id, graph: 'main' });
    expect(event.instructions).toContain(`compile_start {"id":"${answer.compile.id}"}`);
    // its turn ended with that wait: a second request is refused (working on the compile now)
    const again = await call(client, 'compile_request', {});
    expect(again).toMatchObject({ isError: true, structuredContent: { status: 409, error: `you are working on compile ${answer.compile.id}; a compile cannot start another compile` } });
    await client.close();
  });

  it('ask_user returns pending after its time; the answer arrives later as an event and reopens the turn: compile_request succeeds then', async () => {
    const s = await startOn(path.join(base, 'answer ✨'));
    const { client } = await connect({ name: 'claude-code', version: '2' }, { target: agentTarget(s) });
    await ui('POST', '/api/agent/message', { text: 'make it pink and compile' }, s);
    expect((await ok(client, 'wait_for_event', { timeout_s: 5 })).type).toBe('message');
    const asked = await ok(client, 'ask_user', { question: 'Which pink?', choices: ['Hot', 'Pale'], timeout_s: 0.2 });
    expect(asked).toMatchObject({ status: 'pending' });
    // the agent finishes and waits (its turn ends); the artist answers two minutes later
    const waiting = ok(client, 'wait_for_event', { timeout_s: 10 });
    await waitFor(() => s.bridge.waiting === 1, 5000, 'the wait');
    expect((await call(client, 'list_events')).isError).toBeFalsy();
    await ui('POST', `/api/dialogs/${asked.dialogId}/answer`, { action: 'Hot' }, s);
    expect(await waiting).toMatchObject({ type: 'answer', dialogId: asked.dialogId, action: 'Hot' });
    const answer = await ok(client, 'compile_request', { reason: 'Hot pink title' });
    expect(answer.compile).toMatchObject({ requestedBy: 'agent', requestMessage: 'make it pink and compile' });
    await client.close();
  });

  it('a retry after a dropped connection: halugraph still running → the new session gets 409 naming the compile requested before', async () => {
    const s = await startOn(path.join(base, 'retry ✨'));
    const a = await connect({ name: 'claude-code', version: '2' }, { target: agentTarget(s) });
    await ui('POST', '/api/agent/message', { text: 'build it' }, s);
    expect((await ok(a.client, 'wait_for_event', { timeout_s: 5 })).type).toBe('message');
    // a save holds the lock: the request waits; the relay's connection drops meanwhile (the call fails with -32000)
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let inLock!: () => void;
    const locked = new Promise<void>((r) => (inLock = r));
    const saving = s.store.withSaveLock(async () => {
      inLock();
      await held;
    });
    await locked;
    const inFlight = a.client.callTool({ name: 'compile_request', arguments: { reason: 'first' } }).catch((e: unknown) => e);
    await waitFor(() => s.mcp.sessions.length === 1 && s.bridge.turn(s.mcp.sessions[0].consumer) !== null, 5000, 'the session');
    await new Promise((r) => setTimeout(r, 50));
    await a.transport.close();
    expect(await inFlight).toBeInstanceOf(Error);
    release();
    await saving;
    await waitFor(() => s.compiles.list().length === 1, 5000, 'the compile kept');
    const kept = s.compiles.list()[0];
    expect(kept).toMatchObject({ state: 'queued', requestedBy: 'agent', requestReason: 'first' });
    // the relay reconnected: a new session, no turn — the hint names the queued compile (one build)
    const b = await connect({ name: 'claude-code', version: '2' }, { target: agentTarget(s) });
    const retry = await call(b.client, 'compile_request', { reason: 'first' });
    expect(retry).toMatchObject({ isError: true, structuredContent: { status: 409, error: NO_TURN, hint: `Compile ${kept.id} the agent requested is on its way — tell the artist it is coming.` } });
    expect(s.compiles.list()).toHaveLength(1);
    await b.client.close();
  });

  it('a retry after a restart: the compile was interrupted — 409, press F5', async () => {
    const dir = path.join(base, 'retry restart ✨');
    const first = await startOn(dir);
    const a = await connect({ name: 'claude-code', version: '2' }, { target: agentTarget(first) });
    await ui('POST', '/api/agent/message', { text: 'build it' }, first);
    expect((await ok(a.client, 'wait_for_event', { timeout_s: 5 })).type).toBe('message');
    await ok(a.client, 'compile_request', {});
    await a.client.close().catch(() => undefined);
    await first.close();
    const second = await startOn(dir);
    expect(second.compiles.list()[0]).toMatchObject({ state: 'failed', requestedBy: 'agent' });
    const b = await connect({ name: 'claude-code', version: '2' }, { target: agentTarget(second) });
    const retry = await call(b.client, 'compile_request', {});
    expect(retry).toMatchObject({ isError: true, structuredContent: { status: 409, error: NO_TURN, hint: 'Tell the artist to press Compile (F5).' } });
    await b.client.close();
  });
});
