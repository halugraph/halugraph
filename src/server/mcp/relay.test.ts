/**
 * The REAL server behind the project's seeded relay (spec §6.5 "Tests"): `tools/cmd/halugraph-mcp.mjs`
 * spawned the way Claude Code and Codex start it (`node tools/cmd/halugraph-mcp.mjs`, cwd = the project root,
 * through `spawnNodeWatched`, so it never outlives the test run), driven by the official MCP client over its
 * stdio. Covers: tools, an image, resources + a subscription, the relay's environment header (the wait cap),
 * an auto-negotiating client, a health check, offline start, restart, and the relay's exit on end of stdin.
 * *(OpenCode)* An OpenCode-shaped client (its `initialize`, the placeholder prompt fetches, a progress token on every
 * call, the late `notifications/cancelled` ~0.3 s after every result) with the environment of the seeded
 * `opencode.json`: the 540 s cap, nothing cancelled by the late cancels — also right after a reconnect.
 * The relay's own behaviour against a scripted fake server is tested in templates/mcp-relay.test.ts.
 */
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { Client, type JSONRPCMessage, type Transport } from '@modelcontextprotocol/client';
import { startServer, type RunningServer } from '../server';
import { forceKill, removeTree, spawnNodeWatched } from '../testSpawn';
import { LineDecoder } from './framing';

const RELAY = path.join('tools', 'cmd', 'halugraph-mcp.mjs');
const SEEDED = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'templates', 'project', RELAY);
const hasRelay = fs.existsSync(SEEDED);
const SKETCH = 'assets/3cc0cd5b86f24ceb-tap-the-bell.sketch.png';

let base: string;
let gitEnv: NodeJS.ProcessEnv;
const savedHome = process.env.HALUGRAPH_HOME;
const servers: RunningServer[] = [];
const relays: RelayStdio[] = [];
/** Every relay this file spawned, and whether it had to be force-killed (it must exit by itself on end of stdin). */
const spawned: { pid: number; forced: boolean }[] = [];

/** Is a process with this pid still there (the OS process table: `kill(pid, 0)` — POSIX and Windows alike)? */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** An MCP SDK Transport over a spawned relay's stdin / stdout. */
class RelayStdio implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: <T extends JSONRPCMessage>(message: T) => void;
  readonly child: ChildProcess;
  stderr = '';
  readonly exited: Promise<number | null>;
  private readonly started: Promise<void>;

  constructor(root: string, env: Record<string, string> = {}) {
    const childEnv: NodeJS.ProcessEnv = { ...process.env, HALUGRAPH_MCP_DEBUG: '1', ...env };
    for (const k of ['CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS', 'HALUGRAPH_MCP_TOOL_TIMEOUT_SEC']) if (!(k in env)) delete childEnv[k];
    this.child = spawnNodeWatched([RELAY], { cwd: root, env: childEnv });
    if (this.child.pid !== undefined) spawned.push({ pid: this.child.pid, forced: false });
    this.exited = new Promise((resolve) => this.child.on('exit', (code) => resolve(code)));
    this.started = new Promise((resolve) => {
      // the parent-watch preload reads stdin before the relay runs: write only once the relay said it listens
      this.child.stderr!.setEncoding('utf8');
      this.child.stderr!.on('data', (s: string) => {
        this.stderr += s;
        if (this.stderr.includes('started for ')) resolve();
      });
    });
    const decoder = new LineDecoder({
      onLine: (line) => {
        try {
          this.onmessage?.(JSON.parse(line) as JSONRPCMessage);
        } catch (err) {
          this.onerror?.(err as Error);
        }
      },
    });
    this.child.stdout!.on('data', (chunk: Buffer) => decoder.push(chunk));
    this.child.on('exit', () => this.onclose?.());
    relays.push(this);
  }

  async start(): Promise<void> {
    await this.started;
  }

  async send(message: JSONRPCMessage): Promise<void> {
    await this.started;
    await new Promise<void>((resolve, reject) => this.child.stdin!.write(`${JSON.stringify(message)}\n`, (err) => (err ? reject(err) : resolve())));
  }

  async close(): Promise<void> {
    this.child.stdin!.end();
    await Promise.race([this.exited, new Promise((r) => setTimeout(r, 5000).unref())]);
    if (this.child.exitCode === null && this.child.signalCode === null) {
      const entry = spawned.find((e) => e.pid === this.child.pid);
      if (entry) entry.forced = true;
      forceKill(this.child);
    }
  }
}

async function startOn(root: string): Promise<RunningServer> {
  const s = await startServer({ root, port: 0, uiDir: null, git: { env: gitEnv }, terminal: { enabled: false }, mcp: { progressIntervalMs: 100 } });
  servers.push(s);
  return s;
}

async function waitFor<T>(fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, ms = 15_000, what = 'condition'): Promise<T> {
  const until = performance.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (performance.now() > until) throw new Error(`waitFor timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function project(name: string): Promise<string> {
  return path.join(base, name);
}

beforeAll(async () => {
  base = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-mcp-relay-')));
  process.env.HALUGRAPH_HOME = path.join(base, 'home');
  const cfg = path.join(base, 'gitconfig');
  await fsp.writeFile(cfg, '');
  gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: base, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE']) delete gitEnv[k];
});

afterEach(async () => {
  await Promise.all(relays.splice(0).map((r) => r.close()));
});

afterAll(async () => {
  await Promise.all(servers.map((s) => s.close()));
  if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
  else process.env.HALUGRAPH_HOME = savedHome;
  await removeTree(base);
});

describe.skipIf(!hasRelay)('the seeded relay ↔ the real server (skipped only while templates/project has no relay)', () => {
  it('the official client through the relay: tools, an image, a resource, a subscription on a real file edit', async () => {
    const root = await project('relay ✨ one');
    await startOn(root);
    expect(fs.existsSync(path.join(root, RELAY))).toBe(true); // seeded by init
    const client = new Client({ name: 'test-client', version: '1' });
    await client.connect(new RelayStdio(root));
    expect(client.getNegotiatedProtocolVersion()).toBe('2025-11-25');
    const { tools } = await client.listTools();
    expect(tools.length).toBe(30); // *(agent compiles)* + compile_request, *(background tasks)* + task_start / _update / _show, *(graphs by default)* + edit_graphs
    const info = (await client.callTool({ name: 'project_info', arguments: {} })) as { structuredContent: { root: string } };
    expect(info.structuredContent.root).toBe(root);
    const image = (await client.callTool({ name: 'get_attachment', arguments: { file: SKETCH } })) as { content: { type: string; data?: string }[] };
    const block = image.content.find((c) => c.type === 'image');
    expect(Buffer.from(block!.data!, 'base64').equals(fs.readFileSync(path.join(root, SKETCH)))).toBe(true);
    const updated: string[] = [];
    client.setNotificationHandler('notifications/resources/updated', (n) => void updated.push(n.params.uri));
    await client.subscribeResource({ uri: 'halugraph://graph/main' });
    const main = path.join(root, 'graphs', 'main.yml');
    await fsp.writeFile(main, (await fsp.readFile(main, 'utf8')).replace('Main graph', 'Main graph ✨'));
    await waitFor(() => updated.includes('halugraph://graph/main'), 15_000, 'updated through the relay');
    await client.close();
  });

  it('the relay reports its environment: Claude Code with auto-background off gets the 540 s cap', async () => {
    const root = await project('relay ✨ caps');
    await startOn(root);
    const client = new Client({ name: 'claude-code', version: '2.1.286' });
    await client.connect(new RelayStdio(root, { CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '0' }));
    const abort = new AbortController();
    let total: number | undefined;
    await expect(client.callTool({ name: 'wait_for_event', arguments: {} }, { signal: abort.signal, onprogress: (p) => ((total = p.total), abort.abort()) })).rejects.toThrow();
    expect(total).toBe(540);
    await client.close();
  });

  it('an auto-negotiating (2026-era) client falls back to 2025-11-25 through the relay', async () => {
    const root = await project('relay ✨ auto');
    await startOn(root);
    const client = new Client({ name: 'auto', version: '1' }, { versionNegotiation: { mode: 'auto' } });
    await client.connect(new RelayStdio(root));
    expect(client.getNegotiatedProtocolVersion()).toBe('2025-11-25');
    await client.close();
  });

  it('a health check through the relay (initialize, tools/list, end of stdin) never shows an agent; the relay exits', async () => {
    const root = await project('relay ✨ health');
    const s = await startOn(root);
    const relay = new RelayStdio(root);
    const client = new Client({ name: 'claude-code', version: '2.1.286' });
    await client.connect(relay);
    await client.listTools();
    relay.child.stdin!.end();
    expect(await relay.exited).toBe(0);
    await waitFor(() => s.mcp.sessions.length === 0, 5000, 'the session closed');
    expect(s.bridge.presence()).toEqual({ connected: false, waiting: false });
  });

  it('offline start: the relay answers alone, then halugraph starts → list_changed → the tools work', async () => {
    const root = await project('relay ✨ offline');
    // the project exists (an earlier server initialized it), halugraph is not running
    await (await startOn(root)).close();
    const client = new Client({ name: 'test-client', version: '1' });
    let toolsChanged = 0;
    client.setNotificationHandler('notifications/tools/list_changed', () => void toolsChanged++);
    await client.connect(new RelayStdio(root));
    expect((await client.listTools()).tools).toEqual([]);
    const s = await startOn(root);
    await waitFor(() => toolsChanged > 0, 20_000, 'tools/list_changed after halugraph started');
    expect((await client.listTools()).tools.length).toBe(30);
    const r = (await client.callTool({ name: 'wait_for_event', arguments: { timeout_s: 0 } })) as { structuredContent: { type: string } };
    expect(r.structuredContent.type).toBe('timeout');
    expect(s.bridge.presence()).toMatchObject({ connected: true, transport: 'mcp' });
    await client.close();
  });

  it('hello through the relay; end of stdin → the relay exits and the agent drops at once (not after the 90 s window)', async () => {
    const root = await project('relay ✨ presence');
    const s = await startOn(root);
    const relay = new RelayStdio(root);
    const client = new Client({ name: 'claude-code', version: '2.1.286' });
    await client.connect(relay);
    await client.callTool({ name: 'hello', arguments: {} });
    expect(s.bridge.presence()).toMatchObject({ connected: true, name: 'Claude Code', transport: 'mcp' });
    relay.child.stdin!.end();
    expect(await relay.exited).toBe(0);
    await waitFor(() => s.mcp.sessions.length === 0, 5000, 'the session closed');
    expect(s.bridge.presence()).toMatchObject({ connected: false, waiting: false, name: 'Claude Code' });
  });

  it('restart: a blocked wait gets the shutdown event; after a new start the relay reconnects and the tools work again', async () => {
    const root = await project('relay ✨ restart');
    const first = await startOn(root);
    const client = new Client({ name: 'test-client', version: '1' });
    let toolsChanged = 0;
    client.setNotificationHandler('notifications/tools/list_changed', () => void toolsChanged++);
    await client.connect(new RelayStdio(root));
    await client.callTool({ name: 'hello', arguments: { name: 'Before' } });
    const waiting = client.callTool({ name: 'wait_for_event', arguments: { timeout_s: 60 } }) as Promise<{ structuredContent: { type: string } }>;
    await waitFor(() => first.bridge.waiting === 1, 5000, 'waiting');
    await first.close();
    expect((await waiting).structuredContent.type).toBe('shutdown');
    const second = await startOn(root);
    await waitFor(() => toolsChanged > 0, 20_000, 'list_changed after the restart');
    const info = (await client.callTool({ name: 'project_info', arguments: {} })) as { structuredContent: { pid: number; url: string } };
    expect(info.structuredContent.url).toBe(second.url);
    // resuming without hello (the relay replayed the client's initialize): named after the client
    await client.callTool({ name: 'wait_for_event', arguments: { timeout_s: 0 } });
    expect(second.bridge.presence()).toMatchObject({ connected: true, name: 'test-client', transport: 'mcp' });
    await client.close();
  });

  it('Codex gives up on calls without a cancel (tool_timeout_sec): its next call supersedes them — the next message and a dialog answer reach it exactly once', async () => {
    const root = await project('relay ✨ codex');
    const s = await startOn(root);
    const relay = new RelayStdio(root, { HALUGRAPH_MCP_TOOL_TIMEOUT_SEC: '600' });
    // a raw line client, like Codex: it never sends notifications/cancelled for a call it gave up on
    const lines: { id?: unknown; result?: { structuredContent?: Record<string, unknown>; isError?: boolean }; error?: unknown }[] = [];
    relay.onmessage = (m) => void lines.push(m as (typeof lines)[number]);
    await relay.start();
    const send = (msg: Record<string, unknown>) => relay.send({ jsonrpc: '2.0', ...msg } as JSONRPCMessage);
    const reply = (id: number) => waitFor(() => lines.find((l) => l.id === id && ('result' in l || 'error' in l)), 15_000, `the reply to ${id}`);
    const post = async (urlPath: string, body: unknown) => {
      const res = await fetch(new URL(urlPath, s.url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect(res.status, urlPath).toBe(200);
    };
    await send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex-mcp-client', title: 'Codex', version: '0.159.3' } } });
    await reply(1);
    await send({ method: 'notifications/initialized' });
    await send({ id: 2, method: 'tools/call', params: { name: 'hello', arguments: {} } });
    await reply(2);

    await send({ id: 3, method: 'tools/call', params: { name: 'wait_for_event', arguments: {} } });
    await waitFor(() => s.bridge.waiting === 1, 5000, 'call 3 blocks');
    await send({ id: 4, method: 'tools/call', params: { name: 'wait_for_event', arguments: {} } }); // call 3 dropped
    expect((await reply(3)).result).toMatchObject({ structuredContent: { type: 'timeout' } });
    await post('/api/agent/message', { text: 'are you there? ✨' });
    expect((await reply(4)).result?.structuredContent).toMatchObject({ type: 'message', text: 'are you there? ✨' });
    expect(lines.filter((l) => l.result?.structuredContent?.text === 'are you there? ✨')).toHaveLength(1);
    expect(s.bridge.peek()).toEqual([]);

    await send({ id: 5, method: 'tools/call', params: { name: 'ask_user', arguments: { question: 'Which colour? ✨' } } });
    const dialog = await waitFor(() => s.bridge.openDialogs().find((d) => d.markdown === 'Which colour? ✨'), 5000, 'the question shows');
    await send({ id: 6, method: 'tools/call', params: { name: 'wait_for_event', arguments: {} } }); // call 5 dropped
    expect((await reply(5)).result?.structuredContent).toMatchObject({ status: 'pending', dialogId: dialog.id });
    await post(`/api/dialogs/${dialog.id}/answer`, { action: 'Submit', text: 'blue ✨' });
    expect((await reply(6)).result?.structuredContent).toMatchObject({ type: 'answer', dialogId: dialog.id, text: 'blue ✨' });
    expect(lines.filter((l) => l.result?.structuredContent?.text === 'blue ✨')).toHaveLength(1);
    expect(s.bridge.peek()).toEqual([]);
    expect(lines.some((l) => l.error !== undefined || l.result?.isError)).toBe(false);
    await relay.close();
  });

  it('(OpenCode) an opencode client with the seeded opencode.json environment: the 540 s cap; its late cancel after every result, also right after a reconnect, cancels nothing; the relay exits with it', async () => {
    const root = await project('relay ✨ opencode');
    let s = await startOn(root);
    // the environment OpenCode adds to its own (mcp.halugraph.environment), read from the seeded file — never copied here
    const config = JSON.parse(await fsp.readFile(path.join(root, 'opencode.json'), 'utf8')) as { mcp: { halugraph: { command: string[]; environment: Record<string, string> } } };
    expect(config.mcp.halugraph.command).toEqual(['node', RELAY.split(path.sep).join('/')]); // what RelayStdio starts, in the project folder
    const relay = new RelayStdio(root, config.mcp.halugraph.environment);
    type Line = { id?: unknown; method?: string; params?: Record<string, any>; result?: Record<string, any>; error?: unknown };
    const lines: Line[] = [];
    relay.onmessage = (m) => void lines.push(m as Line);
    await relay.start();
    const send = (msg: Record<string, unknown>) => relay.send({ jsonrpc: '2.0', ...msg } as JSONRPCMessage);
    let nextId = 0; // the MCP SDK numbers its requests from 0
    const request = async (method: string, params: Record<string, unknown>): Promise<number> => {
      const id = nextId++;
      await send({ id, method, params });
      return id;
    };
    const reply = (id: number) => waitFor(() => lines.find((l) => l.id === id && ('result' in l || 'error' in l)), 15_000, `the reply to ${id}`);
    /** OpenCode: every call carries a progress token (so progress restarts its timeout), and its step's abort cancels it ~0.3 s after the result. */
    const callTool = (name: string, args: Record<string, unknown> = {}) => request('tools/call', { name, arguments: args, _meta: { progressToken: nextId } });
    const lateCancel = async (id: number) => {
      await new Promise((r) => setTimeout(r, 300));
      await send({ method: 'notifications/cancelled', params: { requestId: id, reason: 'AbortError: The operation was aborted.' } });
    };
    const totalOf = (id: number) => waitFor(() => lines.find((l) => l.method === 'notifications/progress' && l.params?.progressToken === id), 10_000, `progress of ${id}`).then((l) => l.params!.total);
    const post = async (urlPath: string, body: unknown) => {
      const res = await fetch(new URL(urlPath, s.url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect(res.status, urlPath).toBe(200);
    };
    const delivered = (text: string) => lines.filter((l) => l.result?.structuredContent?.text === text);

    // the handshake as OpenCode 1.18.34 sends it, and what its TUI reads at start
    expect((await reply(await request('initialize', { protocolVersion: '2025-11-25', capabilities: { roots: {} }, clientInfo: { name: 'opencode', version: '1.18.34' } }))).result?.protocolVersion).toBe('2025-11-25');
    await send({ method: 'notifications/initialized' });
    for (const [method, params] of [
      ['tools/list', {}],
      ['resources/list', {}],
      ['prompts/list', {}],
      ['prompts/get', { name: 'compile', arguments: { compile_id: '$1' } }],
      ['prompts/get', { name: 'review', arguments: { graph: '$1' } }],
    ] as const) {
      expect((await reply(await request(method, params))).error, method).toBeUndefined();
    }
    expect(s.bridge.presence().connected).toBe(false); // reads never connect the agent

    const hello = await callTool('hello', { name: 'OpenCode' });
    expect((await reply(hello)).result?.structuredContent?.project?.root).toBe(root);
    await lateCancel(hello);
    expect(s.bridge.presence()).toMatchObject({ connected: true, name: 'OpenCode', transport: 'mcp' });

    // a wait: the cap from the reported limit (600 → 540), seen as the progress total
    const w1 = await callTool('wait_for_event');
    expect(await totalOf(w1)).toBe(540);
    await post('/api/agent/message', { text: 'one ✨' });
    expect((await reply(w1)).result?.structuredContent).toMatchObject({ type: 'message', text: 'one ✨' });
    // the next wait may go out before the late cancel of the previous one: the cancel touches neither
    const w2 = await callTool('wait_for_event');
    await waitFor(() => s.bridge.waiting === 1, 5000, 'w2 blocks');
    await lateCancel(w1);
    const afterCancel = lines.length;
    await waitFor(() => lines.slice(afterCancel).some((l) => l.method === 'notifications/progress' && l.params?.progressToken === w2), 10_000, 'w2 still progressing after the cancel');
    expect(s.bridge.waiting).toBe(1);
    expect(s.bridge.peek()).toEqual([]);
    await post('/api/agent/message', { text: 'two ✨' });
    expect((await reply(w2)).result?.structuredContent).toMatchObject({ type: 'message', text: 'two ✨' });
    await lateCancel(w2);
    expect(s.bridge.peek()).toEqual([]);

    // halugraph restarts: the blocked wait gets the shutdown event; the relay reconnects and replays initialize
    const w3 = await callTool('wait_for_event');
    await waitFor(() => s.bridge.waiting === 1, 5000, 'w3 blocks');
    const changedBefore = lines.filter((l) => l.method === 'notifications/tools/list_changed').length;
    await s.close();
    expect((await reply(w3)).result?.structuredContent?.type).toBe('shutdown');
    s = await startOn(root);
    await waitFor(() => lines.filter((l) => l.method === 'notifications/tools/list_changed').length > changedBefore, 20_000, 'list_changed after the restart');
    await lateCancel(w3); // right after the reconnect: an id the new server never saw
    const w4 = await callTool('wait_for_event');
    expect(await totalOf(w4)).toBe(540); // the relay reported its environment again
    await waitFor(() => s.bridge.waiting === 1, 5000, 'w4 blocks');
    expect(s.bridge.presence()).toMatchObject({ connected: true, name: 'OpenCode', transport: 'mcp' }); // named from clientInfo, no hello
    await post('/api/agent/message', { text: 'three ✨' });
    expect((await reply(w4)).result?.structuredContent).toMatchObject({ type: 'message', text: 'three ✨' });
    await lateCancel(w4);
    expect(s.bridge.peek()).toEqual([]);
    for (const text of ['one ✨', 'two ✨', 'three ✨']) expect(delivered(text), text).toHaveLength(1);
    expect(lines.filter((l) => l.error !== undefined || l.result?.isError)).toEqual([]);

    // OpenCode quits: end of stdin → the relay exits by itself, the agent drops at once
    relay.child.stdin!.end();
    expect(await relay.exited).toBe(0);
    await waitFor(() => s.mcp.sessions.length === 0, 5000, 'the session closed');
    expect(s.bridge.presence()).toMatchObject({ connected: false, waiting: false });
  }, 60_000);

  it('every relay of this file exited by itself on end of stdin (never force-killed) and is gone from the OS process table', async () => {
    await Promise.all(relays.splice(0).map((r) => r.close()));
    expect(spawned.length).toBeGreaterThanOrEqual(8);
    expect(spawned.filter((e) => e.forced)).toEqual([]);
    await waitFor(() => spawned.every((e) => !alive(e.pid)), 10_000, 'every relay process gone');
  });
});
