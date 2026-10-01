/**
 * Test helpers for the project's MCP relay `project/tools/cmd/halugraph-mcp.mjs` (spec §6.5 "Transport") —
 * not a test file itself (mcp-relay.test.ts and mcp-template.test.ts use it).
 *
 *  - `makeRelayProject()`: a temp project (`.hlg`, `util/`, the seeded relay in `tools/cmd/`) in a path with
 *    spaces and unicode, as `halugraph init` would seed it.
 *  - `FakeHalugraph`: the server side of `GET /mcp` + `Upgrade: halugraph-mcp`, on the agent socket (POSIX: a
 *    unix socket, Windows: a named pipe) and / or TCP, with a tiny scripted MCP server per connection. It
 *    records every upgrade request and every raw line it receives, can be stopped like a crash (connections
 *    cut, instance.json left behind) and started again, and writes `util/instance.json` like the real server
 *    (spec §5.2). Modes for the failure cases: an HTTP refusal, a server that accepts and never answers, a
 *    101 to another protocol.
 *  - `RelayProcess`: the relay spawned the way an agent CLI does (`node tools/cmd/halugraph-mcp.mjs`, cwd =
 *    where the agent was started), watched by default (`spawnNodeWatched`: it never outlives the test run),
 *    with stdin / stdout as JSON-RPC lines. Raw stdout bytes are kept, so tests can check byte-exact piping
 *    and that nothing but JSON-RPC ever reaches stdout.
 *    `viaCli`: started by a stand-in agent CLI (`FAKE_CLI_SOURCE`) that hands the relay ITS OWN stdio — the
 *    test can kill that CLI hard while the relay's pipes stay open (what a crashed CLI leaves behind when
 *    another process still holds them). `readStdout: false`: nobody ever reads the relay's stdout (a hung
 *    client). `limits`: lower limits for the relay (HALUGRAPH_MCP_TEST_LIMITS), so its watchdog rules can be
 *    tested in seconds.
 *  - `processEntry` / `rssBytesOf` / `cpuSecondsOf`: what the OS says about a pid (POSIX: ps and /proc;
 *    Windows: Win32_Process) — a relay that "exited" must also be gone from the process table.
 *  - `ChildStdioTransport`: an MCP SDK `Transport` over a running `RelayProcess`, so the official client
 *    (`@modelcontextprotocol/client`, the conformance driver) can talk to a relay the test spawned itself.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { JSONRPCMessage, Transport } from '@modelcontextprotocol/client';
import { forceKill, removeTree, spawnNodeWatched } from '../src/server/testSpawn';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** The relay as seeded into every project. */
export const RELAY_SOURCE = path.join(HERE, 'project', 'tools', 'cmd', 'halugraph-mcp.mjs');
export const IS_WINDOWS = process.platform === 'win32';
/**
 * Opt-in: the Node binary the relay runs on instead of this one (`HALUGRAPH_TEST_RELAY_NODE=<path>`), to run the
 * relay tests on the oldest Node the relay supports (18). Such a relay is spawned plainly (the parent-watch
 * preload is this Node's); it still ends with its stdin, i.e. with the test runner.
 */
export const RELAY_NODE = process.env.HALUGRAPH_TEST_RELAY_NODE || null;

/** A JSON-RPC message as the tests see it (loosely typed on purpose: tests check shapes themselves). */
export type Msg = Record<string, unknown> & { id?: unknown; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { code: number; message: string; data?: unknown } };

let unique = 0;
/** A process-unique suffix (pid + counter + time): parallel test files never share a name. */
export function uniqueName(prefix: string): string {
  unique += 1;
  return `${prefix}-${process.pid}-${unique}-${Math.floor(performance.now() * 1000) % 1e9}`;
}

/** Wait until `check()` returns a truthy value (re-checked on `emitter` events and every 20 ms). */
export async function until<T>(check: () => T | undefined | null | false, timeoutMs: number, what: string): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const v = check();
    if (v) return v;
    if (performance.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

export interface RelayProject {
  /** Temp folder holding the project (removed by `dispose`). */
  base: string;
  /** The project root (contains `.hlg`). */
  root: string;
  /** The seeded relay inside the project. */
  relay: string;
  dispose(): Promise<void>;
}

/**
 * A seeded project: `<tmp>/hlg mcp ✨ XXXX/<name>/` with `.hlg`, `util/` and `tools/cmd/halugraph-mcp.mjs`.
 * `marker: false` leaves `.hlg` out (a relay copied outside a project).
 */
export function makeRelayProject(opts: { name?: string; marker?: boolean } = {}): RelayProject {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg mcp ✨ '));
  const root = path.join(base, opts.name ?? 'my project — Kλang');
  fs.mkdirSync(path.join(root, 'util'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tools', 'cmd'), { recursive: true });
  if (opts.marker !== false) fs.writeFileSync(path.join(root, '.hlg'), 'halugraph: 1\nname: >-\n  relay test\nmain: main\n');
  const relay = path.join(root, 'tools', 'cmd', 'halugraph-mcp.mjs');
  fs.copyFileSync(RELAY_SOURCE, relay);
  if (!IS_WINDOWS) fs.chmodSync(relay, 0o755);
  return { base, root, relay, dispose: () => removeTree(base) };
}

/** The agent socket path halugraph would use for `root` on this OS (spec §5.2), or a private named pipe. */
export function agentSocketPath(root: string): string {
  if (IS_WINDOWS) return `\\\\.\\pipe\\${uniqueName('hlg-relay-test')}`;
  const preferred = path.join(root, 'util', 'halugraph.sock');
  return Buffer.byteLength(preferred) <= 100 ? preferred : path.join(os.tmpdir(), `${uniqueName('hlg-relay')}.sock`);
}

// ---------------------------------------------------------------------------
// The fake server
// ---------------------------------------------------------------------------

export interface UpgradeRecord {
  via: 'socket' | 'tcp';
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
}

export interface FakeConn {
  n: number;
  via: 'socket' | 'tcp';
  socket: Duplex;
  /** Raw lines received (without the `\n`). */
  lines: Buffer[];
  /** Raw lines sent (without the `\n`). */
  sent: Buffer[];
  closed: boolean;
  /** Requests the scripted server holds (tools/call `hold`), by JSON id. */
  held: Map<string, Msg>;
}

export type FakeMode =
  | 'mcp'
  /** Accept the connection, never answer the upgrade request. */
  | 'hang'
  /** Answer with this HTTP status (and body) instead of 101. */
  | { status: number; body?: string; contentType?: string }
  /** Answer 101 for another protocol. */
  | { upgradeTo: string };

export interface FakeOptions {
  /** Listen on the agent socket / pipe (default true). */
  socket?: boolean;
  /** Socket / pipe path (default: `agentSocketPath(root)`). */
  socketPath?: string;
  /** Listen on TCP 127.0.0.1 (default true). */
  tcp?: boolean;
  /** TCP port to reuse (a restart on the same port); default ephemeral. */
  port?: number;
  mode?: FakeMode;
  /** Serialize the server's own messages (default `JSON.stringify`); tests use odd forms for the relay's slow path. */
  serialize?: (msg: Msg) => string;
  /** Answer a request yourself: return a message to send, `null` to stay silent, `undefined` for the default. */
  answer?: (msg: Msg, conn: FakeConn) => Msg | null | undefined;
  /** Write util/instance.json once listening (default true); `instance` overrides fields of it. */
  writeInstance?: boolean;
  instance?: Record<string, unknown>;
}

const TOOLS = [
  { name: 'echo', description: 'Echo the arguments.', inputSchema: { type: 'object' } },
  { name: 'hold', description: 'Never answers (until released).', inputSchema: { type: 'object' } },
  { name: 'big', description: 'Answers with a big text.', inputSchema: { type: 'object' } },
];

/** A stand-in for halugraph's MCP endpoint (spec §6.5), for testing the relay alone. */
export class FakeHalugraph extends EventEmitter {
  readonly upgrades: UpgradeRecord[] = [];
  readonly conns: FakeConn[] = [];
  /** Every raw TCP / socket connection accepted (also the ones that never upgraded). */
  readonly sockets = new Set<net.Socket>();
  socketPath: string | null = null;
  port: number | null = null;
  private servers: http.Server[] = [];
  private n = 0;

  constructor(
    readonly root: string,
    readonly opts: FakeOptions = {},
  ) {
    super();
  }

  /** Connections whose socket is still open. */
  get open(): number {
    return this.conns.filter((c) => !c.closed).length;
  }

  /** Raw sockets accepted and not yet closed (upgraded or not). */
  get openSockets(): number {
    return [...this.sockets].filter((s) => !s.destroyed).length;
  }

  /** Every parsed message received, in order (unparseable lines are skipped). */
  received(): Array<{ conn: FakeConn; msg: Msg; raw: Buffer }> {
    const out: Array<{ conn: FakeConn; msg: Msg; raw: Buffer }> = [];
    for (const conn of this.conns) {
      for (const raw of conn.lines) {
        try {
          out.push({ conn, msg: JSON.parse(raw.toString('utf8')) as Msg, raw });
        } catch {
          // not JSON: tests look at conn.lines
        }
      }
    }
    return out;
  }

  async start(): Promise<this> {
    const { socket = true, tcp = true } = this.opts;
    if (socket) {
      this.socketPath = this.opts.socketPath ?? this.socketPath ?? agentSocketPath(this.root);
      if (!IS_WINDOWS) fs.rmSync(this.socketPath, { force: true });
      await this.listen('socket', (srv, cb) => srv.listen(this.socketPath!, cb));
    }
    if (tcp) {
      const srv = await this.listen('tcp', (s, cb) => s.listen(this.opts.port ?? this.port ?? 0, '127.0.0.1', cb));
      this.port = (srv.address() as net.AddressInfo).port;
    }
    if (this.opts.writeInstance !== false) this.writeInstance(this.opts.instance ?? {});
    return this;
  }

  /** Write util/instance.json for this server (fields of `overrides` win). */
  writeInstance(overrides: Record<string, unknown> = {}): void {
    const info = {
      pid: process.pid,
      root: this.root,
      url: this.port ? `http://127.0.0.1:${this.port}/` : 'http://127.0.0.1:1/',
      host: '127.0.0.1',
      port: this.port ?? 1,
      previewPort: null,
      socket: this.socketPath,
      version: 'test',
      startedAt: '2026-10-01T00:00:00.000Z',
      ...overrides,
    };
    fs.mkdirSync(path.join(this.root, 'util'), { recursive: true });
    fs.writeFileSync(path.join(this.root, 'util', 'instance.json'), `${JSON.stringify(info, null, 2)}\n`);
  }

  private listen(via: 'socket' | 'tcp', start: (srv: http.Server, cb: () => void) => void): Promise<http.Server> {
    const srv = http.createServer((req, res) => {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"not found"}');
    });
    srv.on('connection', (s: net.Socket) => {
      this.sockets.add(s);
      s.on('close', () => this.emit('change'));
    });
    srv.on('upgrade', (req, socket, head) => this.onUpgrade(via, req, socket, head));
    this.servers.push(srv);
    return new Promise((resolve, reject) => {
      srv.once('error', reject);
      start(srv, () => resolve(srv));
    });
  }

  private onUpgrade(via: 'socket' | 'tcp', req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    this.upgrades.push({ via, method: req.method ?? '', url: req.url ?? '', headers: req.headers });
    this.emit('change');
    socket.on('error', () => undefined);
    // http.Server sockets allow half-open connections: after the relay's FIN the socket stays open until the
    // server ends its side too (the real endpoint must do the same, or it keeps a zombie per closed relay)
    socket.on('end', () => socket.end());
    const mode = this.opts.mode ?? 'mcp';
    if (mode === 'hang') return;
    if (typeof mode === 'object' && 'status' in mode) {
      const body = mode.body ?? '';
      socket.end(`HTTP/1.1 ${mode.status} Nope\r\nContent-Type: ${mode.contentType ?? 'application/json'}\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
      return;
    }
    const protocol = typeof mode === 'object' && 'upgradeTo' in mode ? mode.upgradeTo : 'halugraph-mcp';
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${protocol}\r\n\r\n`);
    const conn: FakeConn = { n: ++this.n, via, socket, lines: [], sent: [], closed: false, held: new Map() };
    this.conns.push(conn);
    let pending: Buffer[] = [];
    const onData = (chunk: Buffer) => {
      let start = 0;
      for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, start)) {
        const line = pending.length ? Buffer.concat([...pending, chunk.subarray(start, nl)]) : chunk.subarray(start, nl);
        pending = [];
        start = nl + 1;
        conn.lines.push(line);
        this.onLine(conn, line);
      }
      if (start < chunk.length) pending.push(chunk.subarray(start));
    };
    socket.on('data', onData);
    socket.on('close', () => {
      conn.closed = true;
      this.emit('change');
    });
    if (head.length) onData(head);
  }

  private onLine(conn: FakeConn, raw: Buffer): void {
    this.emit('change');
    let msg: Msg;
    try {
      msg = JSON.parse(raw.toString('utf8')) as Msg;
    } catch {
      this.send(conn, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    if (typeof msg !== 'object' || msg === null || Array.isArray(msg) || typeof msg.method !== 'string' || !('id' in msg)) return;
    const custom = this.opts.answer?.(msg, conn);
    if (custom === null) return;
    if (custom !== undefined) return this.send(conn, custom);
    const ok = (result: unknown) => this.send(conn, { jsonrpc: '2.0', id: msg.id, result } as Msg);
    const params = (msg.params ?? {}) as Record<string, unknown>;
    switch (msg.method) {
      case 'initialize':
        return ok({
          protocolVersion: params.protocolVersion,
          capabilities: { tools: { listChanged: true }, resources: { subscribe: true, listChanged: true }, prompts: { listChanged: true }, logging: {} },
          serverInfo: { name: 'fake-halugraph', version: '1.0.0' },
          instructions: 'fake halugraph is running',
        });
      case 'ping':
      case 'logging/setLevel':
      case 'resources/subscribe':
      case 'resources/unsubscribe':
        return ok({});
      case 'tools/list':
        return ok({ tools: TOOLS });
      case 'prompts/list':
        return ok({ prompts: [] });
      case 'resources/list':
        return ok({ resources: [] });
      case 'resources/templates/list':
        return ok({ resourceTemplates: [] });
      case 'tools/call': {
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        if (params.name === 'hold') {
          conn.held.set(JSON.stringify(msg.id), msg);
          return;
        }
        if (params.name === 'big') {
          const text = 'x'.repeat(Number(args.size ?? 0));
          return ok({ content: [{ type: 'text', text }], structuredContent: { size: text.length } });
        }
        if (params.name === 'echo') return ok({ content: [{ type: 'text', text: JSON.stringify(args) }], structuredContent: args });
        return this.send(conn, { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Unknown tool: ${String(params.name)}` } });
      }
      default:
        return this.send(conn, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
    }
  }

  /** Send a message (or a raw line, sent as is plus `\n`) on one connection. */
  send(conn: FakeConn, msg: Msg | string | Buffer): void {
    if (conn.closed) return;
    const text = typeof msg === 'string' || Buffer.isBuffer(msg) ? msg : (this.opts.serialize ?? JSON.stringify)(msg);
    const line = Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8');
    conn.sent.push(line);
    conn.socket.write(Buffer.concat([line, Buffer.from('\n')]));
  }

  /**
   * Write to one connection as fast as the relay takes it (respecting the socket's back-pressure, so the test
   * process itself never piles up more than one piece): notification lines of about `lineBytes`, or — with
   * `newlines: false` — one endless line. Stops when the relay has taken nothing for `idleMs` (`stalled`), the
   * connection closed (`closed`) or `maxBytes` were written. `accepted` = bytes that left this process.
   */
  async flood(conn: FakeConn, opts: { lineBytes?: number; newlines?: boolean; maxBytes?: number; idleMs?: number } = {}): Promise<{ accepted: number; stalled: boolean; closed: boolean }> {
    const { lineBytes = 64 * 1024, newlines = true, maxBytes = 256 * 1024 * 1024, idleMs = 1000 } = opts;
    const piece = newlines
      ? Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'x'.repeat(lineBytes) } })}\n`)
      : Buffer.alloc(lineBytes, 'x');
    const socket = conn.socket as Duplex & { writableLength: number };
    let written = 0;
    const result = (stalled: boolean) => ({ accepted: written - socket.writableLength, stalled, closed: conn.closed });
    while (written < maxBytes) {
      if (conn.closed || socket.destroyed) return result(false);
      written += piece.length;
      if (socket.write(piece)) continue;
      const drained = await new Promise<boolean>((resolve) => {
        const done = (v: boolean) => {
          clearTimeout(timer);
          socket.off('drain', onDrain);
          socket.off('close', onClose);
          resolve(v);
        };
        const onDrain = () => done(true);
        const onClose = () => done(true);
        const timer = setTimeout(() => done(false), idleMs);
        socket.on('drain', onDrain);
        socket.on('close', onClose);
      });
      if (!drained) return result(true);
    }
    return result(false);
  }

  /** Answer a held `hold` call. */
  release(conn: FakeConn, id: unknown, result: Record<string, unknown> = { content: [], structuredContent: { released: true } }): void {
    conn.held.delete(JSON.stringify(id));
    this.send(conn, { jsonrpc: '2.0', id, result } as Msg);
  }

  /** The newest open connection. */
  latest(): FakeConn | undefined {
    return [...this.conns].reverse().find((c) => !c.closed);
  }

  /** Wait until `check()` holds (re-checked whenever something arrives). */
  waitFor<T>(check: () => T | undefined | null | false, timeoutMs: number, what: string): Promise<T> {
    return until(check, timeoutMs, what);
  }

  /**
   * Stop like a crash: listeners closed, every connection cut; instance.json stays unless `removeInstance`.
   */
  async stop(opts: { removeInstance?: boolean } = {}): Promise<void> {
    for (const s of this.sockets) s.destroy();
    for (const c of this.conns) c.socket.destroy();
    await Promise.all(this.servers.map((srv) => new Promise<void>((r) => srv.close(() => r()))));
    this.servers = [];
    if (opts.removeInstance) fs.rmSync(path.join(this.root, 'util', 'instance.json'), { force: true });
  }
}

// ---------------------------------------------------------------------------
// The relay process
// ---------------------------------------------------------------------------

export interface RelaySpawnOptions {
  /** Working folder (default: the project root, where the launcher starts the agent). */
  cwd?: string;
  /** Extra environment (merged over a copy of process.env minus the relay's own variables). */
  env?: Record<string, string | undefined>;
  /**
   * `true` (default): spawnNodeWatched — the relay can never outlive the test run. `false`: a plain
   * `node <relay>` (no parent-watch preload, which itself reacts to the end of stdin) for the tests of the
   * relay's own end-of-stdin handling; such a relay still ends with its stdin, i.e. with the runner.
   */
  watched?: boolean;
  /** Windows: the test will send console control events (spawnNodeWatched `signals`). */
  signals?: boolean;
  /**
   * Started by a stand-in agent CLI (`FAKE_CLI_SOURCE`): `child` is then that CLI (kill it to "crash the CLI"),
   * `relayPid()` the relay, whose stdin is a connection this test holds open (see FAKE_CLI_SOURCE).
   */
  viaCli?: boolean;
  /** false: nobody ever reads the relay's stdout (a hung client; `lines` stays empty). Default true. */
  readStdout?: boolean;
  /** Lower limits for the relay's watchdog rules (HALUGRAPH_MCP_TEST_LIMITS; the relay ignores higher values). */
  limits?: Partial<Record<'watchdogMs' | 'stallMs' | 'maxPendingBytes' | 'maxLineBytes' | 'maxClientLineBytes' | 'maxQueueBytes' | 'maxRssBytes', number>>;
}

/**
 * A stand-in for an agent CLI (Claude Code / Codex start their MCP servers the same way: `node <relay>`, the
 * relay's stdout / stderr are the CLI's pipes). The relay's stdin is a connection to the test (argv[3]: a unix
 * socket, on Windows a named pipe) that the CLI hands over — so killing the CLI hard leaves the relay's stdin
 * open: what a crashed CLI leaves behind when another process still holds the pipe (the test cannot use the
 * CLI's own stdin for that: Node destroys a child's stdin when the child exits). On Windows the relay is
 * started detached: Node puts the children it spawns into a kill-on-close job, which would end the relay
 * together with the CLI and hide what the relay does by itself. The CLI ends when the relay ends.
 */
export const FAKE_CLI_SOURCE = `import { spawn } from 'node:child_process';
import net from 'node:net';
const [relayArg, stdinPath] = process.argv.slice(2);
const input = net.connect(stdinPath, () => {
  const relay = spawn(process.env.HALUGRAPH_TEST_RELAY_NODE || process.execPath, [relayArg], { stdio: [input, 'inherit', 'inherit'], detached: process.platform === 'win32', windowsHide: true });
  process.stderr.write('[fake-cli] relay pid ' + relay.pid + '\\n');
  relay.on('exit', () => process.exit(0));
});
input.on('error', (err) => { process.stderr.write('[fake-cli] ' + err.message + '\\n'); process.exit(2); });
setInterval(() => {}, 1 << 30);
`;

/** The relay as an agent CLI runs it: `node tools/cmd/halugraph-mcp.mjs`, JSON-RPC lines on stdin / stdout. */
export class RelayProcess extends EventEmitter {
  /** The relay (with `viaCli`: the stand-in CLI that started it). */
  readonly child: ChildProcess;
  /** Raw stdout lines (without `\n`). */
  readonly lines: Buffer[] = [];
  /** Raw stdout bytes, exactly as written. */
  stdoutBytes = Buffer.alloc(0);
  stderr = '';
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private nextId = 1;
  private pending: Buffer[] = [];
  /** Lines written before the relay said it started (see the constructor). */
  private early: Buffer[] | null = [];
  private readonly viaCli: boolean;
  /** Where the relay's stdin is written: the child's stdin, or (`viaCli`) the test's end of the connection. */
  private input: (NodeJS.WritableStream & { destroyed?: boolean; writableEnded?: boolean }) | null = null;
  private inputServer: net.Server | null = null;
  private inputPath: string | null = null;

  constructor(relay: string, opts: RelaySpawnOptions & { root: string }) {
    super();
    const env: Record<string, string | undefined> = { ...process.env };
    for (const k of ['CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS', 'HALUGRAPH_MCP_TOOL_TIMEOUT_SEC', 'HALUGRAPH_MCP_TEST_LIMITS']) delete env[k];
    // The debug log's first line says the relay listens on stdin. Writes wait for it: the parent-watch preload of
    // spawnNodeWatched resumes stdin before the relay's module runs, and bytes read in between would be lost.
    env.HALUGRAPH_MCP_DEBUG = '1';
    if (opts.limits) env.HALUGRAPH_MCP_TEST_LIMITS = JSON.stringify(opts.limits);
    Object.assign(env, opts.env ?? {});
    for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
    const cwd = opts.cwd ?? opts.root;
    // The agent CLIs pass the RELATIVE path (`node tools/cmd/halugraph-mcp.mjs`) from the folder they were started in.
    const arg = path.relative(cwd, relay) || relay;
    this.viaCli = opts.viaCli === true;
    if (this.viaCli) {
      // The relay's stdin: a connection to this process (listening on a pipe path binds at once, before the CLI
      // connects). Not watched (no preload in the CLI): the relay still ends with that connection, i.e. with the
      // runner, and the CLI ends with the relay.
      this.inputPath = IS_WINDOWS ? `\\\\.\\pipe\\${uniqueName('hlg-relay-stdin')}` : path.join(os.tmpdir(), `${uniqueName('hlg-in')}.sock`);
      this.inputServer = net.createServer((sock) => {
        sock.on('error', () => undefined);
        this.input = sock;
        this.flushEarly();
      });
      this.inputServer.listen(this.inputPath);
      const cli = path.join(path.dirname(opts.root), `fake-agent-cli-${uniqueName('x')}.mjs`);
      fs.writeFileSync(cli, FAKE_CLI_SOURCE);
      this.child = spawn(process.execPath, [cli, arg, this.inputPath], { cwd, env: env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } else {
      this.child =
        opts.watched === false || RELAY_NODE
          ? spawn(RELAY_NODE ?? process.execPath, [arg], { cwd, env: env as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
          : spawnNodeWatched([arg], { cwd, env: env as NodeJS.ProcessEnv, signals: opts.signals });
      this.child.stdin!.on('error', () => undefined);
      this.input = this.child.stdin!;
    }
    if (opts.readStdout === false) this.child.stdout!.pause();
    else this.child.stdout!.on('data', (chunk: Buffer) => this.onStdout(chunk));
    this.child.stderr!.setEncoding('utf8');
    this.child.stderr!.on('data', (s: string) => {
      this.stderr += s;
      this.flushEarly();
      this.emit('stderr');
    });
    this.exited = new Promise((resolve) =>
      this.child.on('exit', (code, signal) => {
        this.exitInfo = { code, signal };
        this.emit('exit');
        resolve({ code, signal });
      }),
    );
  }

  /** Once the relay said it listens (and, `viaCli`, its stdin connection is there): send what was held back. */
  private flushEarly(): void {
    if (!this.early || !this.input || !this.stderr.includes('[halugraph-mcp] started for ')) return;
    const early = this.early;
    this.early = null;
    for (const line of early) this.input.write(line);
  }

  /** The relay's stdin is still open on this side (`viaCli`: the test's end of the connection). */
  stdinOpen(): boolean {
    return !!this.input && !this.input.destroyed && !this.input.writableEnded;
  }

  private onStdout(chunk: Buffer): void {
    this.stdoutBytes = Buffer.concat([this.stdoutBytes, chunk]);
    let start = 0;
    for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, start)) {
      const line = this.pending.length ? Buffer.concat([...this.pending, chunk.subarray(start, nl)]) : chunk.subarray(start, nl);
      this.pending = [];
      start = nl + 1;
      this.lines.push(line);
      this.emit('line', line);
    }
    if (start < chunk.length) this.pending.push(chunk.subarray(start));
  }

  /** Every stdout line parsed (throws on a line that is not JSON — stdout must be pure JSON-RPC). */
  messages(): Msg[] {
    return this.lines.map((l) => JSON.parse(l.toString('utf8')) as Msg);
  }

  /** Write one raw line (a `\n` is appended); held back until the relay has started. */
  writeLine(raw: string | Buffer): void {
    const line = Buffer.concat([Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8'), Buffer.from('\n')]);
    if (this.early) this.early.push(line);
    else this.input!.write(line);
  }

  /** Resolves once the relay listens on its stdin. */
  started(timeoutMs = 20_000): Promise<void> {
    return until(() => this.early === null, timeoutMs, 'the relay to start').then(() => undefined);
  }

  send(msg: Msg): void {
    this.writeLine(JSON.stringify(msg));
  }

  /** Send a request (fresh numeric id unless given) and wait for the response with that id. */
  async request(method: string, params?: Record<string, unknown>, opts: { id?: unknown; timeoutMs?: number } = {}): Promise<Msg> {
    const id = opts.id === undefined ? this.nextId++ : opts.id;
    const from = this.lines.length;
    this.send({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
    return this.waitFor(() => this.messagesFrom(from).find((m) => !('method' in m) && JSON.stringify(m.id) === JSON.stringify(id)), opts.timeoutMs ?? 10_000, `the answer to ${method} (id ${JSON.stringify(id)})`);
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.send({ jsonrpc: '2.0', method, ...(params ? { params } : {}) });
  }

  /** A fresh request id (for tests that send by hand). */
  id(): number {
    return this.nextId++;
  }

  messagesFrom(index: number): Msg[] {
    return this.lines.slice(index).map((l) => JSON.parse(l.toString('utf8')) as Msg);
  }

  waitFor<T>(check: () => T | undefined | null | false, timeoutMs: number, what: string): Promise<T> {
    return until(check, timeoutMs, `${what} (relay stderr: ${this.stderr.slice(-2000) || '—'})`);
  }

  /**
   * Write lines (`line(i)`, ASCII) to the relay's stdin as fast as it takes them, one batch at a time: how many
   * bytes it took (handed to the OS) before it took nothing for `idleMs` (`stalled`), or all of `maxBytes`. A
   * batch still unwritten when it stalls stays queued here (it goes once the relay reads again). Unlike the
   * stream's `writableLength`, this counts what the relay really took: Node clears a write batch all at once.
   */
  async floodStdin(line: (i: number) => string, opts: { maxBytes: number; idleMs?: number; batchBytes?: number; from?: number }): Promise<{ accepted: number; stalled: boolean; next: number }> {
    await this.started();
    const { maxBytes, idleMs = 1000, batchBytes = 64 * 1024 } = opts;
    let accepted = 0;
    let i = opts.from ?? 0;
    while (accepted < maxBytes) {
      let batch = '';
      while (batch.length < batchBytes) batch += line(i++);
      const took = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), idleMs);
        this.input!.write(batch, () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      if (!took) return { accepted, stalled: true, next: i };
      accepted += batch.length;
    }
    return { accepted, stalled: false, next: i };
  }

  /** Close the relay's stdin (what an agent CLI does when it ends the session), after any held-back lines. */
  endStdin(): void {
    const end = () => this.input?.end();
    if (this.early) void this.started().then(end, end);
    else end();
  }

  /** Wait for the exit, at most `ms`; null when it is still running. */
  async exitWithin(ms: number): Promise<{ code: number | null; signal: NodeJS.Signals | null } | null> {
    return Promise.race([this.exited, new Promise<null>((r) => setTimeout(() => r(null), ms))]);
  }

  /** The relay's pid: the child itself, or (`viaCli`) the one the stand-in CLI reported. */
  relayPid(timeoutMs = 20_000): Promise<number> {
    if (!this.viaCli) return Promise.resolve(this.child.pid!);
    return this.waitFor(() => Number(/\[fake-cli\] relay pid (\d+)/.exec(this.stderr)?.[1]) || null, timeoutMs, 'the relay pid from the stand-in CLI');
  }

  /** Last resort for teardown: kill the process if it is still running (`viaCli`: the relay too). */
  async dispose(): Promise<void> {
    const relayPid = this.viaCli ? Number(/\[fake-cli\] relay pid (\d+)/.exec(this.stderr)?.[1]) || null : null;
    try {
      this.input?.end(); // the relay's stdin (also when the stand-in CLI is gone)
    } catch {
      // already closed
    }
    if (relayPid !== null && !(await until(() => !pidAlive(relayPid), 5000, 'the relay to end').then(() => true, () => false))) forceKill(relayPid);
    if (this.inputServer) {
      const server = this.inputServer;
      this.inputServer = null;
      await new Promise<void>((r) => server.close(() => r()));
      if (!IS_WINDOWS && this.inputPath) fs.rmSync(this.inputPath, { force: true });
    }
    if (this.exitInfo) return;
    if (await this.exitWithin(3000)) return;
    forceKill(this.child);
    await this.exitWithin(5000);
  }
}

/** Is `pid` running (kill(pid, 0); POSIX and Windows alike)? Fast — for polling; `processEntry` asks the OS table. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The OS process table's entry for `pid` (POSIX: `ps`, a zombie counts as gone; Windows: Win32_Process), or
 * null when there is none.
 */
export function processEntry(pid: number): { commandLine: string } | null {
  if (IS_WINDOWS) {
    const script = `Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" | ForEach-Object { 'found|' + $_.CommandLine }`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    if (r.status !== 0) throw new Error(`Win32_Process query failed: ${r.stderr || r.error?.message}`);
    const line = (r.stdout ?? '').split(/\r?\n/).find((l) => l.startsWith('found|'));
    return line ? { commandLine: line.slice('found|'.length) } : null;
  }
  const r = spawnSync('ps', ['-o', 'stat=,args=', '-p', String(pid)], { encoding: 'utf8' });
  const out = (r.stdout ?? '').trim();
  if (!out || out.startsWith('Z')) return null;
  return { commandLine: out.replace(/^\S+\s+/, '') };
}

/** Resident memory of `pid` in bytes (Linux: /proc; macOS: ps; Windows: Win32_Process WorkingSetSize). */
export function rssBytesOf(pid: number): number {
  if (IS_WINDOWS) {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").WorkingSetSize`], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    return Number((r.stdout ?? '').trim());
  }
  if (process.platform === 'linux') return Number(/VmRSS:\s*(\d+) kB/.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1]) * 1024;
  return Number(spawnSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim()) * 1024;
}

/** CPU time (user + system) `pid` used so far, in seconds (Linux: /proc; macOS: ps; Windows: Win32_Process). */
export function cpuSecondsOf(pid: number): number {
  if (IS_WINDOWS) {
    const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}"; [string]([double]$p.UserModeTime + [double]$p.KernelModeTime)`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    return Number((r.stdout ?? '').trim()) / 1e7; // 100 ns units
  }
  if (process.platform === 'linux') {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' '); // after "pid (comm) ": field 3 (state) first
    const ticks = Number(spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).stdout.trim()) || 100;
    return (Number(fields[11]) + Number(fields[12])) / ticks; // utime, stime (fields 14 and 15)
  }
  const [m, s] = spawnSync('ps', ['-o', 'time=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim().split(':');
  return Number(m) * 60 + Number(s);
}

/** Spawn the seeded relay of `project` (see RelaySpawnOptions). */
export function spawnRelay(project: RelayProject, opts: RelaySpawnOptions = {}): RelayProcess {
  return new RelayProcess(project.relay, { ...opts, root: project.root });
}

// ---------------------------------------------------------------------------
// The official MCP client over a relay the test spawned
// ---------------------------------------------------------------------------

/** An MCP SDK `Transport` over a running RelayProcess (the SDK's own StdioClientTransport spawns by itself). */
export class ChildStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: <T extends JSONRPCMessage>(message: T) => void;
  private closed = false;

  constructor(private readonly relay: RelayProcess) {}

  async start(): Promise<void> {
    this.relay.on('line', (line: Buffer) => {
      try {
        this.onmessage?.(JSON.parse(line.toString('utf8')) as JSONRPCMessage);
      } catch (err) {
        this.onerror?.(err as Error);
      }
    });
    this.relay.on('exit', () => this.close());
  }

  async send(message: JSONRPCMessage): Promise<void> {
    this.relay.writeLine(JSON.stringify(message));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }
}
