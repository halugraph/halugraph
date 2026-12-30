/**
 * One MCP session over an in-memory duplex (spec §6.5): the real AgentBridge, store and compile manager
 * of a temp project behind it. Presence (a health check never connects; hello / wait_for_event hold the
 * presence until the pipe closes), the cancel / event race on seeded schedules (an event is delivered
 * exactly once: answered, or back in the queue), close = cancel, progress, the wait caps, shutdown,
 * oversized lines, a reader that stopped reading. *(OpenCode)* Its late `notifications/cancelled` ~0.3 s after every
 * result changes nothing, and its placeholder prompt fetches (`$1`) are reads.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Duplex } from 'node:stream';
import { MCP_PROTOCOL_VERSIONS } from '../../shared/api';
import type { AgentEvent } from '../../shared/types';
import { makeRng } from '../../shared/testHelpers';
import { AgentActivity } from '../activity';
import { AgentBridge } from '../bridge';
import { CompileManager } from '../compiles';
import { Git } from '../git';
import { createAgentOps } from '../http';
import { initProject } from '../init';
import { ProjectStore } from '../store';
import { removeTree } from '../testSpawn';
import { LineDecoder } from './framing';
import { McpSession, type SessionOptions } from './session';
import type { McpServices } from './tools';
import type { RelayEnv } from './waitCaps';

type Msg = Record<string, any>;

let base: string;
let root: string;
let gitEnv: NodeJS.ProcessEnv;
const bridges: AgentBridge[] = [];

beforeAll(async () => {
  base = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-mcp-session-')));
  const cfg = path.join(base, 'gitconfig');
  await fsp.writeFile(cfg, '');
  gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: base, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE']) delete gitEnv[k];
  root = path.join(base, 'session proj ✨');
  await initProject(root, { name: 'Session ✨', git: { env: gitEnv } });
}, 30_000);

afterEach(() => {
  for (const b of bridges.splice(0)) b.dispose();
});

afterAll(async () => {
  await removeTree(base);
});

async function services(bridgeOpts: ConstructorParameters<typeof AgentBridge>[0] = {}): Promise<McpServices> {
  const store = new ProjectStore(root);
  const git = new Git(root, { env: gitEnv });
  const compiles = new CompileManager(root, store, git);
  await compiles.load();
  const bridge = new AgentBridge({ root, ...bridgeOpts });
  bridges.push(bridge);
  const hlg = await store.readHlg();
  const info = () => ({ root, hlg, version: '9.9.9', url: 'http://127.0.0.1:1/', previewBaseUrl: 'http://127.0.0.1:2/preview/', socket: null, pid: process.pid });
  return { root, info, bridge, store, compiles, ops: createAgentOps({ root, store, compiles, bridge, info }), logError: () => undefined };
}

interface Pipe {
  session: McpSession;
  socket: Duplex;
  out: Msg[];
  send(msg: unknown): void;
  /** Feed a line synchronously (no stream hop): for exact orderings. */
  feed(msg: unknown): void;
  response(id: string | number): Msg | undefined;
  request(method: string, params?: Msg, id?: string | number): Promise<Msg>;
  init(name?: string): Promise<void>;
  closed: Promise<void>;
}

let nextId = 1;

function tick(): Promise<void> {
  return new Promise((r) => setImmediate(r));
}

function pipe(svc: McpServices, opts: Partial<SessionOptions> & { env?: RelayEnv; hold?: boolean } = {}): Pipe {
  const out: Msg[] = [];
  const decoder = new LineDecoder({ onLine: (l) => out.push(JSON.parse(l)) });
  const socket = new Duplex({
    read() {},
    write(chunk: Buffer, _enc, cb) {
      decoder.push(Buffer.from(chunk));
      if (!opts.hold) cb(); // `hold`: a reader that stopped reading (the write never completes)
    },
    final(cb) {
      cb();
    },
  });
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  const session = new McpSession({ socket, services: svc, env: opts.env ?? {}, progressIntervalMs: 20, ...opts });
  const p: Pipe = {
    session,
    socket,
    out,
    closed,
    send: (msg) => socket.push(Buffer.from(`${typeof msg === 'string' ? msg : JSON.stringify(msg)}\n`)),
    feed: (msg) => session.connection.handleLine(typeof msg === 'string' ? msg : JSON.stringify(msg)),
    response: (id) => out.find((m) => m.id === id && ('result' in m || 'error' in m)),
    async request(method, params, id = nextId++) {
      p.send({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
      const until = performance.now() + 5000;
      while (performance.now() < until) {
        const r = p.response(id);
        if (r) return r;
        await new Promise((r2) => setTimeout(r2, 2));
      }
      throw new Error(`no response to ${method}`);
    },
    async init(name = 'test-client') {
      await p.request('initialize', { protocolVersion: MCP_PROTOCOL_VERSIONS[0], capabilities: {}, clientInfo: { name, version: '1' } });
      p.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      await tick();
    },
  };
  return p;
}

const toolCall = (name: string, args: Msg = {}, meta?: Msg): Msg => ({ name, arguments: args, ...(meta ? { _meta: meta } : {}) });

describe('presence', () => {
  it('a health check (initialize, tools/list, prompts/list, resources/list, close) never shows an agent', async () => {
    const svc = await services();
    const changes: unknown[] = [];
    svc.bridge.on('change', () => changes.push(svc.bridge.presence()));
    const p = pipe(svc);
    await p.init('claude-code');
    expect((await p.request('tools/list')).result.tools.length).toBeGreaterThan(20);
    await p.request('prompts/list');
    await p.request('resources/list');
    p.socket.push(null);
    await p.closed;
    expect(svc.bridge.presence()).toEqual({ connected: false, waiting: false });
    expect(changes).toEqual([]);
  });

  it('hello holds the presence while the pipe is open (beyond the request window); closing releases it', async () => {
    const svc = await services({ presenceWindowMs: 1 });
    const p = pipe(svc);
    await p.init('claude-code');
    const hello = await p.request('tools/call', toolCall('hello'));
    expect(hello.result.structuredContent.project.root).toBe(root);
    await new Promise((r) => setTimeout(r, 30));
    expect(svc.bridge.presence()).toMatchObject({ connected: true, name: 'Claude Code', transport: 'mcp' });
    p.socket.push(null);
    await p.closed;
    await new Promise((r) => setTimeout(r, 5));
    expect(svc.bridge.presence().connected).toBe(false);
  });

  it('closing the last greeted pipe drops the agent at once — even with the default 90 s window and a call just before', async () => {
    const svc = await services();
    const p = pipe(svc);
    await p.init('claude-code');
    await p.request('tools/call', toolCall('hello'));
    await p.request('tools/call', toolCall('notify', { message: 'bye' }));
    expect(svc.bridge.presence()).toMatchObject({ connected: true, transport: 'mcp' });
    const seen: boolean[] = [];
    svc.bridge.on('change', () => seen.push(svc.bridge.presence().connected));
    p.socket.push(null); // the relay's stdin ended: it closes its side
    await p.closed;
    expect(svc.bridge.presence()).toMatchObject({ connected: false, waiting: false, name: 'Claude Code' });
    expect(seen).toContain(false); // broadcast, so the UI shows it at once
  });

  it('a session that greets with wait_for_event and no hello (the relay resuming after a crash) names the agent from clientInfo', async () => {
    for (const [clientInfo, name] of [
      [{ name: 'claude-code', version: '2.1.286' }, 'Claude Code'],
      [{ name: 'codex-mcp-client', version: '0.159.3' }, 'Codex'],
      [{ name: 'opencode', version: '1.18.34' }, 'OpenCode'],
      [{ name: 'my-agent', title: 'My Agent ✨', version: '1' }, 'My Agent ✨'],
      [{ name: 'plain-agent', version: '1' }, 'plain-agent'],
    ] as const) {
      const svc = await services();
      const p = pipe(svc);
      await p.request('initialize', { protocolVersion: MCP_PROTOCOL_VERSIONS[0], capabilities: {}, clientInfo });
      const r = await p.request('tools/call', toolCall('wait_for_event', { timeout_s: 0 }));
      expect(r.result.structuredContent.type).toBe('timeout');
      expect(svc.bridge.presence(), JSON.stringify(clientInfo)).toMatchObject({ connected: true, name, transport: 'mcp' });
      p.socket.destroy();
    }
  });

  it('a wait_for_event names a known client anew and keeps the name of any other; hello without a name uses the client\'s title', async () => {
    const svc = await services();
    svc.bridge.hello('Named by hello');
    const p = pipe(svc);
    await p.init('claude-code');
    await p.request('tools/call', toolCall('wait_for_event', { timeout_s: 0 }));
    expect(svc.bridge.presence().name).toBe('Claude Code');
    p.socket.destroy();

    const svc1 = await services();
    svc1.bridge.hello('Named by hello');
    const p1 = pipe(svc1);
    await p1.init('x-agent');
    await p1.request('tools/call', toolCall('wait_for_event', { timeout_s: 0 }));
    expect(svc1.bridge.presence().name).toBe('Named by hello');
    p1.socket.destroy();

    const svc2 = await services();
    const p2 = pipe(svc2);
    await p2.request('initialize', { protocolVersion: MCP_PROTOCOL_VERSIONS[0], capabilities: {}, clientInfo: { name: 'x-agent', title: 'X Agent', version: '1' } });
    await p2.request('tools/call', toolCall('hello'));
    expect(svc2.bridge.presence().name).toBe('X Agent');
    p2.socket.destroy();
  });

  it('tool calls are agent activity; list / read requests are not', async () => {
    const svc = await services();
    svc.bridge.hello('Someone'); // greeted earlier (another transport)
    await new Promise((r) => setTimeout(r, 5));
    const before = svc.bridge.presence().lastSeen;
    const p = pipe(svc);
    await p.init();
    await p.request('tools/list');
    await p.request('resources/read', { uri: 'halugraph://project' });
    expect(svc.bridge.presence().lastSeen).toBe(before);
    await p.request('tools/call', toolCall('project_info'));
    expect(svc.bridge.presence().lastSeen).not.toBe(before);
    p.socket.destroy();
  });

  it('(M7) the cloud idle rule: tool calls note agent activity except hello / wait_for_event / list_events; protocol requests never', async () => {
    let now = Date.UTC(2026, 9, 1, 8, 0, 0);
    const svc = await services();
    const activity = new AgentActivity(() => now);
    svc.agentActivity = activity;
    const p = pipe(svc);
    await p.init();
    await p.request('ping');
    await p.request('tools/list');
    await p.request('resources/read', { uri: 'halugraph://project' });
    await p.request('tools/call', toolCall('hello'));
    await p.request('tools/call', toolCall('list_events'));
    await p.request('tools/call', toolCall('wait_for_event', { timeout_s: 0 }));
    expect(activity.lastAt()).toBeNull();
    now += 1000;
    await p.request('tools/call', toolCall('project_info'));
    expect(activity.lastAt()).toBe('2026-10-01T08:00:01.000Z');
    now += 1000;
    await p.request('tools/call', toolCall('no_such_tool'));
    expect(activity.lastAt()).toBe('2026-10-01T08:00:02.000Z'); // still a call by the agent
    p.socket.destroy();
  });

  it('a wait cut by a closed pipe is no activity: with nothing else recent the agent drops at once', async () => {
    const svc = await services({ presenceWindowMs: 50 });
    const p = pipe(svc);
    await p.init();
    p.send({ jsonrpc: '2.0', id: 'w', method: 'tools/call', params: toolCall('wait_for_event', { timeout_s: 30 }) });
    for (let i = 0; i < 50 && !svc.bridge.presence().waiting; i++) await tick();
    expect(svc.bridge.presence()).toMatchObject({ connected: true, waiting: true, transport: 'mcp' });
    await new Promise((r) => setTimeout(r, 80)); // the wait started > 50 ms ago
    p.socket.destroy();
    await p.closed;
    expect(svc.bridge.presence()).toMatchObject({ connected: false, waiting: false });
    expect(p.response('w')).toBeUndefined();
  });
});

describe('wait_for_event: the cancel / event race', () => {
  it('seeded interleavings of a cancel and an arriving event: the event is answered or back in the queue — exactly once', async () => {
    const seed = 6503;
    const rng = makeRng(seed);
    const svc = await services();
    const p = pipe(svc);
    await p.init();
    const schedules = ['event-then-cancel', 'cancel-then-event', 'event-microtask-cancel', 'cancel-microtask-event', 'event-tick-cancel', 'cancel-tick-event'] as const;
    for (let round = 0; round < 120; round++) {
      const id = `r${round}`;
      const schedule = rng.pick(schedules);
      p.send({ jsonrpc: '2.0', id, method: 'tools/call', params: toolCall('wait_for_event', { timeout_s: 30 }) });
      for (let i = 0; i < 50 && svc.bridge.waiting === 0; i++) await tick();
      expect(svc.bridge.waiting, `seed ${seed} round ${round}`).toBe(1);
      const text = `ev ${round}`;
      const event = () => void svc.bridge.enqueue({ type: 'message', text, instructions: 'x' });
      const cancel = () => p.feed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'user-cancel' } });
      const [first, second] = schedule.startsWith('event') ? [event, cancel] : [cancel, event];
      first();
      if (schedule.includes('microtask')) await Promise.resolve();
      if (schedule.includes('tick')) await tick();
      second();
      for (let i = 0; i < 5; i++) await tick();
      const answered = p.response(id);
      const queued = svc.bridge.peek().filter((e) => e.type === 'message' && e.text === text);
      const label = `seed ${seed} round ${round} (${schedule})`;
      expect(Number(answered !== undefined) + queued.length, label).toBe(1);
      if (answered) expect(answered.result.structuredContent, label).toMatchObject({ type: 'message', text });
      if (schedule.startsWith('cancel')) expect(answered, `${label}: the cancel came first`).toBeUndefined();
      expect(svc.bridge.waiting, label).toBe(0);
      // empty the queue for the next round
      for (const e of svc.bridge.peek()) void e, await svc.bridge.wait(0).promise;
    }
    p.socket.destroy();
  });

  it('seeded interleavings of a closing pipe and an arriving event: never lost', async () => {
    const seed = 6504;
    const rng = makeRng(seed);
    const svc = await services();
    for (let round = 0; round < 40; round++) {
      const p = pipe(svc);
      await p.init();
      p.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: toolCall('wait_for_event', { timeout_s: 30 }) });
      for (let i = 0; i < 50 && svc.bridge.waiting === 0; i++) await tick();
      const text = `close ${round}`;
      const event = () => void svc.bridge.enqueue({ type: 'message', text, instructions: 'x' });
      const close = () => p.socket.destroy();
      const eventFirst = rng.chance(0.5);
      (eventFirst ? event : close)();
      if (rng.chance(0.5)) await Promise.resolve();
      (eventFirst ? close : event)();
      await p.closed;
      for (let i = 0; i < 5; i++) await tick();
      const answered = p.response(1);
      const queued = svc.bridge.peek().filter((e) => e.type === 'message' && e.text === text);
      expect(Number(answered !== undefined) + queued.length, `seed ${seed} round ${round}`).toBe(1);
      for (const e of svc.bridge.peek()) void e, await svc.bridge.wait(0).promise;
    }
  });
});

/**
 * The HTTP route's waiter, exactly as http.ts drives it (alive at delivery, cancelOnClose, requeue when
 * gone). `got`: the event the HTTP response carried (undefined: none — a cancelled waiter never settles).
 */
function cliWait(bridge: AgentBridge): { readonly got: AgentEvent | undefined; close(): void } {
  let open = true;
  let got: AgentEvent | undefined;
  const w = bridge.wait(30_000, { alive: () => open });
  void w.promise.then((e) => {
    if (!open) {
      if (e.type !== 'timeout' && e.type !== 'shutdown') bridge.requeue(e);
      return;
    }
    got = e;
  });
  return {
    get got() {
      return got;
    },
    close() {
      open = false;
      w.cancel();
    },
  };
}

describe('an HTTP (CLI) long-poll and an MCP wait at the same time', () => {
  it('seeded schedules of events, MCP cancels and HTTP closes: every event reaches exactly one agent call, or stays queued', async () => {
    const seed = 6506;
    const rng = makeRng(seed);
    const svc = await services();
    const p = pipe(svc);
    await p.init();
    let sent = 0;
    for (let round = 0; round < 80; round++) {
      const label = `seed ${seed} round ${round}`;
      const id = `m${round}`;
      const mcpFirst = rng.chance(0.5);
      let cli: ReturnType<typeof cliWait> | null = null;
      const startMcp = async () => {
        p.send({ jsonrpc: '2.0', id, method: 'tools/call', params: toolCall('wait_for_event', { timeout_s: 30 }) });
        const before = svc.bridge.waiting;
        for (let i = 0; i < 50 && svc.bridge.waiting === before; i++) await tick();
      };
      if (mcpFirst) await startMcp();
      cli = cliWait(svc.bridge);
      if (!mcpFirst) await startMcp();
      expect(svc.bridge.waiting, label).toBe(2);
      const texts: string[] = [];
      const steps: ('event' | 'mcp-cancel' | 'cli-close')[] = ['event', 'event', ...(rng.chance(0.5) ? (['event'] as const) : []), 'mcp-cancel', 'cli-close'];
      for (let i = steps.length - 1; i > 0; i--) {
        const j = rng.int(i + 1);
        [steps[i], steps[j]] = [steps[j], steps[i]];
      }
      for (const step of steps) {
        if (step === 'event') {
          const text = `e${sent++}`;
          texts.push(text);
          svc.bridge.enqueue({ type: 'message', text, instructions: 'x' });
        } else if (step === 'mcp-cancel') p.feed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } });
        else cli.close();
        const pause = rng.int(3);
        if (pause === 1) await Promise.resolve();
        if (pause === 2) await tick();
      }
      for (let i = 0; i < 5; i++) await tick();
      const viaMcp = p.response(id)?.result?.structuredContent;
      const viaCli = cli.got;
      const delivered = [viaMcp?.text, viaCli && viaCli.type === 'message' ? viaCli.text : undefined].filter((t): t is string => t !== undefined);
      const queued = svc.bridge.peek().map((e) => (e.type === 'message' ? e.text : e.type));
      expect([...delivered, ...queued].sort(), `${label} (${steps.join(', ')})`).toEqual([...texts].sort());
      expect(svc.bridge.waiting, label).toBe(0);
      svc.bridge.removeEvents(() => true);
    }
    p.socket.destroy();
  });
});

describe('ask_user: the cancel / answer race', () => {
  it('seeded interleavings of a cancel and the artist answering: the answer reaches the call or becomes an answer event — exactly once', async () => {
    const seed = 6505;
    const rng = makeRng(seed);
    const svc = await services();
    const p = pipe(svc);
    await p.init();
    const schedules = ['answer-then-cancel', 'cancel-then-answer', 'answer-microtask-cancel', 'cancel-microtask-answer', 'answer-tick-cancel', 'cancel-tick-answer'] as const;
    for (let round = 0; round < 90; round++) {
      const id = `q${round}`;
      const schedule = rng.pick(schedules);
      p.send({ jsonrpc: '2.0', id, method: 'tools/call', params: toolCall('ask_user', { question: `Q${round}?`, timeout_s: 30 }) });
      let dialogId = '';
      for (let i = 0; i < 100 && !dialogId; i++) {
        dialogId = svc.bridge.openDialogs().find((d) => d.markdown === `Q${round}?`)?.id ?? '';
        await tick();
      }
      for (let i = 0; i < 20; i++) await tick(); // the call is blocked in waitDialog now
      const answer = () => void svc.bridge.answerDialog(dialogId, 'Submit', `a${round}`);
      const cancel = () => p.feed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } });
      const [first, second] = schedule.startsWith('answer') ? [answer, cancel] : [cancel, answer];
      first();
      if (schedule.includes('microtask')) await Promise.resolve();
      if (schedule.includes('tick')) await tick();
      second();
      for (let i = 0; i < 5; i++) await tick();
      const answered = p.response(id)?.result?.structuredContent;
      const events = svc.bridge.peek().filter((e) => e.type === 'answer' && e.dialogId === dialogId);
      const label = `seed ${seed} round ${round} (${schedule})`;
      expect(Number(answered?.status === 'answered') + events.length, label).toBe(1);
      if (answered) expect(answered, label).toMatchObject({ status: 'answered', text: `a${round}` });
      for (const e of svc.bridge.peek()) void e, await svc.bridge.wait(0).promise;
    }
    p.socket.destroy();
  });
});

describe('dialog answers are delivered exactly once', () => {
  it('ask_user → pending, the answer event is taken, then a dialog_wait read is cancelled: no second answer event', async () => {
    const svc = await services();
    const p = pipe(svc);
    await p.init();
    const asked = await p.request('tools/call', toolCall('ask_user', { question: 'Colour?', timeout_s: 0 }));
    const dialogId = asked.result.structuredContent.dialogId;
    expect(asked.result.structuredContent.status).toBe('pending');
    svc.bridge.answerDialog(dialogId, 'Submit', 'blue');
    const event = await p.request('tools/call', toolCall('wait_for_event', { timeout_s: 0 }));
    expect(event.result.structuredContent).toMatchObject({ type: 'answer', dialogId, text: 'blue' });
    // the agent double-checks the (closed) dialog and the user presses Esc at that moment
    p.feed({ jsonrpc: '2.0', id: 'dw', method: 'tools/call', params: toolCall('dialog_wait', { id: dialogId, timeout_s: 5 }) });
    p.feed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'dw' } });
    for (let i = 0; i < 5; i++) await tick();
    expect(svc.bridge.peek().filter((e) => e.type === 'answer')).toEqual([]);
    p.socket.destroy();
  });
});

describe('a new waiting call supersedes the call still blocked on its session (Codex gives up on a call without a cancel)', () => {
  /** Run ticks until `cond` holds (at most 200); fails naming `what` otherwise. */
  async function until(cond: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 200 && !cond(); i++) await tick();
    expect(cond(), what).toBe(true);
  }
  const call = (id: string | number, name: string, args: Msg = {}): Msg => ({ jsonrpc: '2.0', id, method: 'tools/call', params: toolCall(name, args) });
  const result = (p: Pipe, id: string | number): Msg | undefined => p.response(id)?.result?.structuredContent;
  /** Every response that carried the message event `text` (any call of the pipe). */
  const carrying = (p: Pipe, text: string): Msg[] => p.out.filter((m) => m.result?.structuredContent?.type === 'message' && m.result.structuredContent.text === text);
  async function openDialog(svc: McpServices, markdown: string): Promise<string> {
    let id = '';
    await until(() => (id = svc.bridge.openDialogs().find((d) => d.markdown === markdown)?.id ?? '') !== '', `dialog ${markdown}`);
    return id;
  }

  it('the Codex scenario: wait_for_event dropped without a cancel, then wait_for_event again → the old call answers timeout, the next event reaches the new call — exactly once', async () => {
    const svc = await services();
    const p = pipe(svc);
    await p.init('codex-mcp-client');
    await p.request('tools/call', toolCall('hello'));
    p.send(call(3, 'wait_for_event'));
    await until(() => svc.bridge.waiting === 1, 'call 3 blocks');
    // Codex's tool_timeout_sec passed: it forgets call 3 (no notifications/cancelled) and waits again
    p.send(call(4, 'wait_for_event'));
    await until(() => p.response(3) !== undefined, 'the abandoned call 3 is answered');
    expect(p.response(3)!.result).toMatchObject({ structuredContent: { type: 'timeout', instructions: expect.stringContaining('wait_for_event') } });
    expect(p.response(3)!.result.isError).toBeUndefined();
    expect(svc.bridge.waiting).toBe(1); // call 4 took over
    expect(svc.bridge.presence()).toMatchObject({ connected: true, waiting: true, transport: 'mcp' });
    svc.bridge.enqueue({ type: 'message', text: 'are you there? ✨', instructions: 'x' });
    await until(() => p.response(4) !== undefined, 'call 4 is answered');
    expect(result(p, 4)).toMatchObject({ type: 'message', text: 'are you there? ✨' });
    expect(carrying(p, 'are you there? ✨')).toHaveLength(1);
    expect(svc.bridge.peek()).toEqual([]);
    p.socket.destroy();
  });

  it('an event that resolved into the old call at that very moment goes back to the front of the queue and reaches the new call', async () => {
    const svc = await services();
    const p = pipe(svc);
    await p.init('codex-mcp-client');
    p.send(call('old', 'wait_for_event'));
    await until(() => svc.bridge.waiting === 1, 'the old call blocks');
    svc.bridge.enqueue({ type: 'message', text: 'held', instructions: 'x' }); // resolves the old call's waiter …
    p.feed(call('new', 'wait_for_event')); // … and the new call supersedes it before its callback ran
    await until(() => p.response('old') !== undefined && p.response('new') !== undefined, 'both answered');
    expect(result(p, 'old')).toMatchObject({ type: 'timeout' });
    expect(result(p, 'new')).toMatchObject({ type: 'message', text: 'held' });
    expect(carrying(p, 'held')).toHaveLength(1);
    expect(svc.bridge.peek()).toEqual([]);
    p.socket.destroy();
  });

  it('a poll (wait_for_event timeout_s 0) supersedes too: the dropped call no longer takes the events', async () => {
    const svc = await services();
    const p = pipe(svc);
    await p.init('codex-mcp-client');
    p.send(call('old', 'wait_for_event'));
    await until(() => svc.bridge.waiting === 1, 'the old call blocks');
    const poll = await p.request('tools/call', toolCall('wait_for_event', { timeout_s: 0 }), 'poll');
    expect(poll.result.structuredContent.type).toBe('timeout');
    await until(() => p.response('old') !== undefined, 'the old call is answered');
    expect(result(p, 'old')!.type).toBe('timeout');
    expect(svc.bridge.waiting).toBe(0);
    svc.bridge.enqueue({ type: 'message', text: 'queued for the next wait', instructions: 'x' });
    expect(svc.bridge.peek()).toEqual([expect.objectContaining({ text: 'queued for the next wait' })]);
    p.socket.destroy();
  });

  it('ask_user dropped, ask_user again → the first answers pending; its dialog stays open and an answer to it becomes an answer event; the second gets its own answer', async () => {
    const svc = await services();
    const p = pipe(svc);
    await p.init('codex-mcp-client');
    p.send(call('q1', 'ask_user', { question: 'First?' }));
    const first = await openDialog(svc, 'First?');
    p.send(call('q2', 'ask_user', { question: 'Second?' }));
    const second = await openDialog(svc, 'Second?');
    await until(() => p.response('q1') !== undefined, 'q1 is answered');
    expect(result(p, 'q1')).toEqual({ status: 'pending', dialogId: first, hint: expect.stringContaining('wait_for_event') });
    expect(svc.bridge.dialog(first)?.state).toBe('open');
    svc.bridge.answerDialog(first, 'Submit', 'one'); // the artist answers the first question after all
    expect(svc.bridge.peek()).toEqual([expect.objectContaining({ type: 'answer', dialogId: first, text: 'one' })]);
    svc.bridge.answerDialog(second, 'Submit', 'two');
    await until(() => p.response('q2') !== undefined, 'q2 is answered');
    expect(result(p, 'q2')).toEqual({ status: 'answered', action: 'Submit', text: 'two', dialogId: second });
    expect(svc.bridge.peek().filter((e) => e.type === 'answer' && e.dialogId === second)).toEqual([]);
    expect(p.response('q1')!.result.structuredContent.status).toBe('pending'); // answered once
    p.socket.destroy();
  });

  it('dialog_wait dropped, dialog_wait again on the same dialog → the first returns it still open; the answer reaches the second only', async () => {
    const svc = await services();
    const p = pipe(svc);
    await p.init('codex-mcp-client');
    const shown = await p.request('tools/call', toolCall('show_dialog', { title: 'Plan', markdown: 'x', wait: false }));
    const id = shown.result.structuredContent.dialog.id;
    p.send(call('w1', 'dialog_wait', { id }));
    for (let i = 0; i < 10; i++) await tick();
    p.send(call('w2', 'dialog_wait', { id }));
    await until(() => p.response('w1') !== undefined, 'w1 is answered');
    expect(result(p, 'w1')).toMatchObject({ dialog: { id, state: 'open' } });
    expect(result(p, 'w1')!.dialog.answer).toBeUndefined();
    svc.bridge.answerDialog(id, 'OK');
    await until(() => p.response('w2') !== undefined, 'w2 is answered');
    expect(result(p, 'w2')).toMatchObject({ dialog: { id, state: 'answered', answer: { action: 'OK' } } });
    expect(svc.bridge.peek()).toEqual([]);
    p.socket.destroy();
  });

  it.each([
    ['ask_user', { question: 'Colour?' }, (r: Msg, id: string) => expect(r).toEqual({ status: 'pending', dialogId: id, hint: expect.any(String) })],
    ['show_dialog', { title: 'Colour?', markdown: 'Colour?' }, (r: Msg, id: string) => expect(r).toMatchObject({ dialog: { id, state: 'open' } })],
  ] as const)('%s (waiting) dropped, then wait_for_event → the dialog call returns the dialog still open; the answer arrives as an answer event in the wait — once', async (tool, args, check) => {
    const svc = await services();
    const p = pipe(svc);
    await p.init('codex-mcp-client');
    p.send(call('ask', tool, args));
    const id = await openDialog(svc, 'Colour?');
    p.send(call('wait', 'wait_for_event'));
    await until(() => p.response('ask') !== undefined, 'the dialog call is answered');
    check(result(p, 'ask')!, id);
    await until(() => svc.bridge.waiting === 1, 'the wait blocks');
    svc.bridge.answerDialog(id, tool === 'ask_user' ? 'Submit' : 'OK', 'blue');
    await until(() => p.response('wait') !== undefined, 'the wait is answered');
    expect(result(p, 'wait')).toMatchObject({ type: 'answer', dialogId: id, text: 'blue', instructions: expect.stringContaining('ask_user / show_dialog') });
    expect(svc.bridge.peek()).toEqual([]);
    p.socket.destroy();
  });

  it('an answer that resolved into the dropped dialog call at that very moment becomes an answer event for the new wait — once', async () => {
    const svc = await services();
    const p = pipe(svc);
    await p.init('codex-mcp-client');
    p.send(call('ask', 'ask_user', { question: 'Held?' }));
    const id = await openDialog(svc, 'Held?');
    for (let i = 0; i < 10; i++) await tick(); // the ask blocks in its dialog wait
    svc.bridge.answerDialog(id, 'Submit', 'held answer'); // resolves the ask's waiter …
    p.feed(call('wait', 'wait_for_event')); // … and the wait supersedes the ask before its callback ran
    await until(() => p.response('ask') !== undefined && p.response('wait') !== undefined, 'both answered');
    expect(result(p, 'ask')).toEqual({ status: 'pending', dialogId: id, hint: expect.any(String) });
    expect(result(p, 'wait')).toMatchObject({ type: 'answer', dialogId: id, text: 'held answer' });
    expect(p.out.filter((m) => m.result?.structuredContent?.text === 'held answer')).toHaveLength(1);
    expect(svc.bridge.peek()).toEqual([]);
    p.socket.destroy();
  });

  it('wait_for_event dropped, then ask_user → the wait answers timeout; an event meanwhile stays queued for the next wait', async () => {
    const svc = await services();
    const p = pipe(svc);
    await p.init('codex-mcp-client');
    p.send(call('wait', 'wait_for_event'));
    await until(() => svc.bridge.waiting === 1, 'the wait blocks');
    p.send(call('ask', 'ask_user', { question: 'Still there?' }));
    const id = await openDialog(svc, 'Still there?');
    await until(() => p.response('wait') !== undefined, 'the wait is answered');
    expect(result(p, 'wait')!.type).toBe('timeout');
    expect(svc.bridge.waiting).toBe(0);
    svc.bridge.enqueue({ type: 'message', text: 'meanwhile', instructions: 'x' });
    expect(svc.bridge.peek()).toEqual([expect.objectContaining({ text: 'meanwhile' })]);
    svc.bridge.answerDialog(id, 'Submit', 'yes');
    await until(() => p.response('ask') !== undefined, 'the ask is answered');
    expect(result(p, 'ask')).toMatchObject({ status: 'answered', text: 'yes' });
    expect(result(p, 'ask')).toMatchObject({ status: 'answered' });
    const next = await p.request('tools/call', toolCall('wait_for_event', { timeout_s: 0 }));
    expect(next.result.structuredContent).toMatchObject({ type: 'message', text: 'meanwhile' });
    p.socket.destroy();
  });

  it('calls that do not wait supersede nothing: other tools, ask_user timeout_s 0, show_dialog wait:false, dialog_wait timeout_s 0 or on a closed dialog', async () => {
    const svc = await services();
    const p = pipe(svc);
    await p.init('codex-mcp-client');
    const closed = await p.request('tools/call', toolCall('show_dialog', { title: 'Closed', markdown: '', wait: false }));
    svc.bridge.cancelDialog(closed.result.structuredContent.dialog.id);
    p.send(call('wait', 'wait_for_event'));
    await until(() => svc.bridge.waiting === 1, 'the wait blocks');
    for (const [name, args] of [
      ['notify', { message: 'hi' }],
      ['list_events', {}],
      ['project_info', {}],
      ['ask_user', { question: 'Later?', timeout_s: 0 }],
      ['show_dialog', { title: 'Shown', markdown: '', wait: false }],
      ['dialog_wait', { id: closed.result.structuredContent.dialog.id, timeout_s: 5 }],
    ] as const) {
      const r = await p.request('tools/call', toolCall(name, args));
      expect(r.result.isError, name).toBeUndefined();
      if (name === 'show_dialog') {
        const open = await p.request('tools/call', toolCall('dialog_wait', { id: r.result.structuredContent.dialog.id, timeout_s: 0 }));
        expect(open.result.structuredContent.dialog.state).toBe('open');
      }
    }
    expect(p.response('wait')).toBeUndefined();
    expect(svc.bridge.waiting).toBe(1);
    svc.bridge.enqueue({ type: 'message', text: 'still yours', instructions: 'x' });
    await until(() => p.response('wait') !== undefined, 'the wait is answered');
    expect(result(p, 'wait')).toMatchObject({ type: 'message', text: 'still yours' });
    p.socket.destroy();
  });

  it('other sessions (another agent) and HTTP long-polls are unaffected: waiters stay FIFO, only the own blocked call is superseded', async () => {
    const svc = await services();
    const a = pipe(svc);
    const b = pipe(svc);
    await a.init('codex-mcp-client');
    await b.init('codex-mcp-client');
    a.send(call('a1', 'wait_for_event'));
    await until(() => svc.bridge.waiting === 1, 'a1 blocks');
    const cli = cliWait(svc.bridge);
    b.send(call('b1', 'wait_for_event'));
    await until(() => svc.bridge.waiting === 3, 'b1 blocks');
    b.send(call('b2', 'wait_for_event')); // supersedes b1 only
    await until(() => b.response('b1') !== undefined, 'b1 is answered');
    expect(result(b, 'b1')!.type).toBe('timeout');
    expect(a.response('a1')).toBeUndefined();
    expect(cli.got).toBeUndefined();
    expect(svc.bridge.waiting).toBe(3);
    // a second agent's ask_user does not touch the first agent's wait either
    b.send(call('b-ask', 'ask_user', { question: 'B?' }));
    const bDialog = await openDialog(svc, 'B?');
    await until(() => b.response('b2') !== undefined, 'b2 is answered (its own session asked)');
    expect(result(b, 'b2')!.type).toBe('timeout');
    expect(a.response('a1')).toBeUndefined();
    expect(svc.bridge.waiting).toBe(2);
    // FIFO over the remaining waiters: a1 (oldest), then the CLI long-poll
    svc.bridge.enqueue({ type: 'message', text: 'first', instructions: 'x' });
    svc.bridge.enqueue({ type: 'message', text: 'second', instructions: 'x' });
    await until(() => a.response('a1') !== undefined && cli.got !== undefined, 'a1 and the CLI wait are answered');
    expect(result(a, 'a1')).toMatchObject({ type: 'message', text: 'first' });
    expect(cli.got).toMatchObject({ type: 'message', text: 'second' });
    svc.bridge.answerDialog(bDialog, 'Submit', 'b');
    await until(() => b.response('b-ask') !== undefined, 'b-ask is answered');
    expect(result(b, 'b-ask')).toMatchObject({ status: 'answered', text: 'b' });
    expect(svc.bridge.peek()).toEqual([]);
    a.socket.destroy();
    b.socket.destroy();
  });

  it('seeded schedules of new calls (wait_for_event, ask_user), events, answers, cancels and a closing pipe: every event and answer arrives exactly once, never in a superseded call', async () => {
    const seed = 6507;
    const rng = makeRng(seed);
    const svc = await services();
    let n = 0;
    type Kind = 'wait' | 'ask' | 'event' | 'answer' | 'cancel' | 'close';
    const kinds: readonly Kind[] = ['wait', 'wait', 'ask', 'event', 'event', 'answer', 'cancel', 'close'];
    interface Call {
      id: string;
      step: number;
      /** The step of the next waiting call that started while this one was still blocked. */
      supersededAt?: number;
      cancelled: boolean;
    }
    for (let round = 0; round < 80; round++) {
      const p = pipe(svc);
      await p.init('codex-mcp-client');
      const calls: Call[] = [];
      const eventAt = new Map<string, number>();
      const answerAt = new Map<string, number>();
      const dialogs: string[] = [];
      const steps: Kind[] = [];
      let closed = false;
      const total = 4 + rng.int(8);
      for (let step = 0; step < total; step++) {
        const kind = rng.pick(kinds);
        steps.push(kind);
        if (kind === 'wait' || kind === 'ask') {
          if (closed) continue;
          for (const c of calls) if (c.supersededAt === undefined && !c.cancelled && !p.response(c.id)) c.supersededAt = step;
          const id = `r${round}-${calls.length}`;
          calls.push({ id, step, cancelled: false });
          if (kind === 'wait') p.feed(call(id, 'wait_for_event', { timeout_s: 30 }));
          else {
            p.feed(call(id, 'ask_user', { question: `Q ${id}`, timeout_s: 30 }));
            const d = svc.bridge.openDialogs().find((x) => x.markdown === `Q ${id}`);
            if (d) dialogs.push(d.id);
          }
        } else if (kind === 'event') {
          const text = `e${n++}`;
          eventAt.set(text, step);
          svc.bridge.enqueue({ type: 'message', text, instructions: 'x' });
        } else if (kind === 'answer') {
          const open = dialogs.filter((d) => svc.bridge.dialog(d)?.state === 'open');
          if (open.length) {
            const d = rng.pick(open);
            answerAt.set(d, step);
            svc.bridge.answerDialog(d, 'Submit', `a${n++}`);
          }
        } else if (kind === 'cancel') {
          if (calls.length && !closed) {
            const c = rng.pick(calls);
            c.cancelled = true;
            p.feed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: c.id } });
          }
        } else if (!closed) {
          closed = true;
          p.socket.destroy();
        }
        const pause = rng.int(3);
        if (pause === 1) await Promise.resolve();
        if (pause === 2) await tick();
      }
      for (let i = 0; i < 5; i++) await tick();
      const label = `seed ${seed} round ${round} (${steps.join(', ')})`;
      if (!closed) {
        // every call but the newest was answered (a superseded one with its time-is-up result) or cancelled
        for (const c of calls.slice(0, -1)) expect(p.response(c.id) !== undefined || c.cancelled, `${label}: ${c.id} answered`).toBe(true);
        p.socket.destroy();
      }
      await p.closed;
      for (let i = 0; i < 5; i++) await tick();
      expect(svc.bridge.waiting, label).toBe(0);
      const byId = new Map(calls.map((c) => [c.id, c]));
      for (const c of calls) {
        const responses = p.out.filter((m) => m.id === c.id && ('result' in m || 'error' in m));
        expect(responses.length, `${label}: ${c.id} answered at most once`).toBeLessThanOrEqual(1);
        expect(responses[0]?.error, `${label}: ${c.id}`).toBeUndefined();
        expect(responses[0]?.result?.isError, `${label}: ${c.id}`).toBeUndefined();
      }
      const responses = p.out.filter((m) => byId.has(m.id) && m.result);
      // events: answered once or still queued — and never handed to a call superseded before the event arrived
      const queued = svc.bridge.peek();
      for (const [text, at] of eventAt) {
        const got = responses.filter((m) => m.result.structuredContent?.type === 'message' && m.result.structuredContent.text === text);
        const left = queued.filter((e) => e.type === 'message' && e.text === text);
        expect(got.length + left.length, `${label}: event ${text}`).toBe(1);
        for (const m of got) {
          const c = byId.get(m.id)!;
          expect(c.supersededAt === undefined || at < c.supersededAt, `${label}: ${text} went into ${c.id}, superseded at ${c.supersededAt}`).toBe(true);
        }
      }
      // answers: in the ask_user result, in an answer event of a wait, or a queued answer event — once
      for (const [dialogId, at] of answerAt) {
        const got = responses.filter((m) => {
          const r = m.result.structuredContent ?? {};
          return r.dialogId === dialogId && (r.status === 'answered' || r.type === 'answer');
        });
        const left = queued.filter((e) => e.type === 'answer' && e.dialogId === dialogId);
        expect(got.length + left.length, `${label}: answer to ${dialogId}`).toBe(1);
        for (const m of got) {
          const c = byId.get(m.id)!;
          expect(c.supersededAt === undefined || at < c.supersededAt, `${label}: the answer to ${dialogId} went into ${c.id}, superseded at ${c.supersededAt}`).toBe(true);
        }
      }
      for (const d of dialogs) svc.bridge.cancelDialog(d);
      svc.bridge.removeEvents(() => true);
    }
  });
});

describe('(OpenCode) the late cancel: notifications/cancelled ~0.3 s after every result changes nothing', () => {
  async function until(cond: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 400 && !cond(); i++) await tick();
    expect(cond(), what).toBe(true);
  }
  const call = (id: string, name: string, args: Msg = {}): Msg => ({ jsonrpc: '2.0', id, method: 'tools/call', params: toolCall(name, args, { progressToken: id }) });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('seeded rounds — wait_for_event with an event, ask_user answered, show_dialog answered, a superseded call: nothing re-queued, no answer event, the next waiting call untouched', async () => {
    const seed = 6508;
    const rng = makeRng(seed);
    const svc = await services();
    const p = pipe(svc);
    await p.init('opencode');
    await p.request('tools/call', toolCall('hello', { name: 'OpenCode' }));
    const kinds = ['event', 'ask', 'dialog', 'superseded'] as const;
    // ms between the result and the cancel (OpenCode: ~300); 0 = in the same tick the result was seen
    const delays = [0, 0, 1, 5, 20, 60, 150, 300, 500];
    for (let round = 0; round < 16; round++) {
      const kind = kinds[round % kinds.length];
      const id = `n${round}`;
      const next = `n${round}-next`;
      const delay = rng.pick(delays);
      const nextFirst = kind === 'superseded' || rng.chance(0.5);
      const label = `seed ${seed} round ${round} (${kind}, cancel after ${delay} ms, next call ${nextFirst ? 'before' : 'after'} it)`;
      let dialogId = '';
      if (kind === 'event' || kind === 'superseded') {
        p.send(call(id, 'wait_for_event', { timeout_s: 30 }));
        await until(() => svc.bridge.waiting === 1, `${label}: the call blocks`);
        if (kind === 'event') svc.bridge.enqueue({ type: 'message', text: `ev ${round}`, instructions: 'x' });
        else p.send(call(next, 'wait_for_event', { timeout_s: 30 })); // supersedes the call (OpenCode never does; a client could)
      } else {
        const markdown = `Q ${round}?`;
        p.send(kind === 'ask' ? call(id, 'ask_user', { question: markdown, timeout_s: 30 }) : call(id, 'show_dialog', { title: `D ${round}`, markdown, timeout_s: 30 }));
        await until(() => (dialogId = svc.bridge.openDialogs().find((d) => d.markdown === markdown)?.id ?? '') !== '', `${label}: the dialog shows`);
        for (let i = 0; i < 10; i++) await tick(); // the call blocks in its dialog wait
        svc.bridge.answerDialog(dialogId, kind === 'ask' ? 'Submit' : 'OK', `a ${round}`);
      }
      await until(() => p.response(id) !== undefined, `${label}: the call is answered`);
      const result = p.response(id)!.result.structuredContent;
      if (kind === 'event') expect(result, label).toMatchObject({ type: 'message', text: `ev ${round}` });
      if (kind === 'superseded') expect(result.type, label).toBe('timeout');
      if (kind === 'ask') expect(result, label).toMatchObject({ status: 'answered', text: `a ${round}`, dialogId });
      if (kind === 'dialog') expect(result, label).toMatchObject({ dialog: { id: dialogId, state: 'answered' } });
      if (nextFirst && kind !== 'superseded') p.send(call(next, 'wait_for_event', { timeout_s: 30 }));
      if (nextFirst) await until(() => svc.bridge.waiting === 1, `${label}: the next call blocks`);
      if (delay > 0) await sleep(delay);
      p.feed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'AbortError: The operation was aborted.' } });
      for (let i = 0; i < 5; i++) await tick();
      if (!nextFirst) {
        p.send(call(next, 'wait_for_event', { timeout_s: 30 }));
        await until(() => svc.bridge.waiting === 1, `${label}: the next call blocks`);
      }
      // nothing went back into the queue, no answer event, the call answered once, the next call still waits
      expect(svc.bridge.peek(), label).toEqual([]);
      expect(p.out.filter((m) => m.id === id && ('result' in m || 'error' in m)), label).toHaveLength(1);
      expect(p.response(next), label).toBeUndefined();
      expect(svc.bridge.waiting, label).toBe(1);
      if (dialogId) expect(svc.bridge.dialog(dialogId)?.state, label).toBe('answered');
      // and the next event reaches the next call, once
      svc.bridge.enqueue({ type: 'message', text: `after ${round}`, instructions: 'x' });
      await until(() => p.response(next) !== undefined, `${label}: the next call is answered`);
      expect(p.response(next)!.result.structuredContent, label).toMatchObject({ type: 'message', text: `after ${round}` });
      expect(p.out.filter((m) => m.result?.structuredContent?.text === `after ${round}`), label).toHaveLength(1);
      expect(svc.bridge.peek(), label).toEqual([]);
      // the next call's own late cancel, at once: nothing either
      p.feed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: next, reason: 'AbortError: The operation was aborted.' } });
      for (let i = 0; i < 3; i++) await tick();
      expect(svc.bridge.peek(), label).toEqual([]);
    }
    expect(p.out.some((m) => 'error' in m || m.result?.isError), 'no error at all').toBe(false);
    expect(svc.bridge.presence()).toMatchObject({ connected: true, name: 'OpenCode', transport: 'mcp' });
    p.socket.destroy();
  });
});

describe('(OpenCode) placeholder prompt fetches are reads', () => {
  it('prompts/list + prompts/get with "$1" right after initialize and between two waits: no greeting, no presence hold, no activity', async () => {
    let now = Date.UTC(2026, 9, 2, 10, 15, 0);
    const svc = await services();
    const activity = new AgentActivity(() => now);
    svc.agentActivity = activity;
    const changes: unknown[] = [];
    svc.bridge.on('change', () => changes.push(svc.bridge.presence()));
    const p = pipe(svc);
    await p.init('opencode');
    const fetches = async (): Promise<void> => {
      expect((await p.request('prompts/list')).result.prompts.map((x: Msg) => x.name)).toEqual(['compile', 'review']);
      const compile = await p.request('prompts/get', { name: 'compile', arguments: { compile_id: '$1' } });
      expect(compile.result.messages[0].content.text.split('\n')[0]).toBe('Work on compile "$1" (empty quotes: the next compile event).');
      const review = await p.request('prompts/get', { name: 'review', arguments: { graph: '$1' } });
      expect(review.result.messages[0].content.text.split('\n')[0]).toBe('Review graph "$1" (empty quotes: the main graph, "main").');
    };
    await fetches(); // OpenCode's TUI does this at start, before the model said anything
    now += 1000;
    expect(svc.bridge.presence()).toEqual({ connected: false, waiting: false });
    expect(changes).toEqual([]);
    expect(activity.lastAt()).toBeNull();
    // the agent starts its loop: the wait greets …
    await p.request('tools/call', toolCall('wait_for_event', { timeout_s: 0 }));
    expect(svc.bridge.presence()).toMatchObject({ connected: true, name: 'OpenCode', transport: 'mcp' });
    const seen = svc.bridge.presence().lastSeen;
    changes.length = 0;
    await new Promise((r) => setTimeout(r, 5));
    now += 1000;
    await fetches(); // … a fetch between two waits (a /halugraph:compile typed meanwhile) is no activity
    expect(svc.bridge.presence().lastSeen).toBe(seen);
    expect(activity.lastAt()).toBeNull();
    expect(changes).toEqual([]);
    await p.request('tools/call', toolCall('wait_for_event', { timeout_s: 0 }));
    expect(svc.bridge.presence()).toMatchObject({ connected: true, name: 'OpenCode', transport: 'mcp' });
    p.socket.destroy();
  });

  it('a pipe that only fetched prompts holds no presence: closing it changes nothing', async () => {
    const svc = await services();
    const changes: unknown[] = [];
    svc.bridge.on('change', () => changes.push(svc.bridge.presence()));
    const p = pipe(svc);
    await p.init('opencode');
    await p.request('prompts/get', { name: 'compile', arguments: { compile_id: '$1' } });
    await p.request('prompts/get', { name: 'review', arguments: { graph: '$1' } });
    p.socket.push(null);
    await p.closed;
    expect(svc.bridge.presence()).toEqual({ connected: false, waiting: false });
    expect(changes).toEqual([]);
  });
});

describe('progress and caps', () => {
  it('progress while blocking: only with a token, increasing, the cap as total; the answer ends it', async () => {
    const svc = await services();
    const p = pipe(svc);
    await p.init();
    const r = await p.request('tools/call', toolCall('wait_for_event', { timeout_s: 0.2 }, { progressToken: 'pt' }), 'p1');
    expect(r.result.structuredContent.type).toBe('timeout');
    const progress = p.out.filter((m) => m.method === 'notifications/progress').map((m) => m.params);
    expect(progress.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < progress.length; i++) expect(progress[i].progress).toBeGreaterThan(progress[i - 1].progress);
    expect(progress.every((x) => x.progressToken === 'pt' && x.total === 0.2 && /Waiting/.test(x.message))).toBe(true);
    const responseAt = p.out.findIndex((m) => m.id === 'p1');
    expect(p.out.slice(responseAt).some((m) => m.method === 'notifications/progress')).toBe(false);
    await new Promise((r2) => setTimeout(r2, 60));
    expect(p.out.slice(responseAt).some((m) => m.method === 'notifications/progress')).toBe(false);
    p.out.length = 0;
    await p.request('tools/call', toolCall('wait_for_event', { timeout_s: 0.1 }));
    expect(p.out.some((m) => m.method === 'notifications/progress')).toBe(false);
    p.socket.destroy();
  });

  it.each([
    ['claude-code', { autoBackgroundMs: '0' }, 540],
    ['claude-code', {}, 100],
    ['codex-mcp-client', { toolTimeoutSec: '300' }, 240],
    ['opencode', { toolTimeoutSec: '600' }, 540],
    ['opencode', {}, 50],
    ['other', {}, 50],
  ] as const)('%s %j: timeout_s defaults to and is clamped to %d s (seen as the progress total)', async (name, env, cap) => {
    const svc = await services();
    const p = pipe(svc, { env });
    await p.init(name);
    expect(p.session.waitCapSeconds()).toBe(cap);
    for (const args of [{}, { timeout_s: 100_000 }]) {
      p.out.length = 0;
      p.send({ jsonrpc: '2.0', id: 'c', method: 'tools/call', params: toolCall('wait_for_event', args, { progressToken: 1 }) });
      for (let i = 0; i < 200 && !p.out.some((m) => m.method === 'notifications/progress'); i++) await new Promise((r) => setTimeout(r, 5));
      expect(p.out.find((m) => m.method === 'notifications/progress')?.params.total).toBe(cap);
      p.feed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'c' } });
      await tick();
    }
    expect(svc.bridge.waiting).toBe(0);
    p.socket.destroy();
  });

  it('ask_user is capped the same way, and a cancelled ask leaves the dialog open (the answer becomes an answer event)', async () => {
    const svc = await services();
    const p = pipe(svc);
    await p.init('other');
    p.send({ jsonrpc: '2.0', id: 'a', method: 'tools/call', params: toolCall('ask_user', { question: 'Q?', timeout_s: 9999 }, { progressToken: 2 }) });
    for (let i = 0; i < 200 && !p.out.some((m) => m.method === 'notifications/progress'); i++) await new Promise((r) => setTimeout(r, 5));
    expect(p.out.find((m) => m.method === 'notifications/progress')?.params.total).toBe(50);
    p.feed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'a' } });
    await tick();
    const [dialog] = svc.bridge.openDialogs();
    svc.bridge.answerDialog(dialog.id, 'Submit', 'late');
    expect(svc.bridge.peek()).toEqual([expect.objectContaining({ type: 'answer', dialogId: dialog.id, text: 'late' })]);
    expect(p.response('a')).toBeUndefined();
    p.socket.destroy();
  });
});

describe('shutdown, oversized lines, a stuck reader', () => {
  it('bridge.shutdown answers the blocked wait with the shutdown event (MCP text); session.shutdown then ends the pipe', async () => {
    const svc = await services();
    const p = pipe(svc);
    await p.init();
    p.send({ jsonrpc: '2.0', id: 's', method: 'tools/call', params: toolCall('wait_for_event', { timeout_s: 30 }) });
    for (let i = 0; i < 50 && svc.bridge.waiting === 0; i++) await tick();
    svc.bridge.shutdown();
    const started = performance.now();
    await p.session.shutdown(1000);
    expect(performance.now() - started).toBeLessThan(500);
    expect(p.response('s')?.result.structuredContent).toMatchObject({ type: 'shutdown', instructions: expect.stringContaining('do not call wait_for_event again') });
    await p.closed;
    expect(p.session.open).toBe(false);
  });

  it('shutdown gives a slow request at most the grace time, then the pipe is ended anyway', async () => {
    const svc = await services();
    const p = pipe(svc);
    await p.init();
    // a dialog wait is not ended by bridge.shutdown() when it was never called: simulate a long call
    p.send({ jsonrpc: '2.0', id: 'slow', method: 'tools/call', params: toolCall('show_dialog', { title: 't', markdown: '', timeout_s: 30 }) });
    for (let i = 0; i < 50 && svc.bridge.openDialogs().length === 0; i++) await tick();
    const started = performance.now();
    await p.session.shutdown(100);
    const took = performance.now() - started;
    expect(took).toBeGreaterThanOrEqual(90);
    expect(took).toBeLessThan(1000);
    expect(p.session.open).toBe(false);
  });

  it('a line over the limit → -32600 with its id; the session goes on', async () => {
    const svc = await services();
    const p = pipe(svc, { maxLineBytes: 2048 });
    await p.init();
    p.send({ jsonrpc: '2.0', id: 77, method: 'tools/call', params: toolCall('notify', { message: 'x'.repeat(5000) }) });
    for (let i = 0; i < 50 && !p.response(77); i++) await tick();
    expect(p.response(77)).toMatchObject({ error: { code: -32600, message: expect.stringContaining('2048 bytes') } });
    expect((await p.request('ping')).result).toEqual({});
    p.socket.destroy();
  });

  it('a client that stops reading is dropped once too much output piles up (no unbounded memory)', async () => {
    const svc = await services();
    const p = pipe(svc, { hold: true, maxPendingWriteBytes: 4096 });
    p.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', clientInfo: { name: 'x' } } });
    for (let i = 0; i < 50 && p.session.open; i++) {
      p.send({ jsonrpc: '2.0', id: `l${i}`, method: 'tools/list' });
      await tick();
    }
    expect(p.session.open).toBe(false);
    expect(p.socket.destroyed).toBe(true);
  });

  it('a connection that never sends initialize is closed after initTimeoutMs (ping does not count); an initialized one stays', async () => {
    const svc = await services();
    const idle = pipe(svc, { initTimeoutMs: 60 });
    const pinging = pipe(svc, { initTimeoutMs: 60 });
    const live = pipe(svc, { initTimeoutMs: 60 });
    await live.init();
    expect((await pinging.request('ping', undefined, 'first-ping')).result).toEqual({}); // answered before initialize …
    for (let i = 0; i < 6 && pinging.session.open; i++) {
      pinging.send({ jsonrpc: '2.0', id: `ping${i}`, method: 'ping' }); // … but it keeps no connection alive
      await new Promise((r) => setTimeout(r, 20));
    }
    const closedInTime = await Promise.race([Promise.all([idle.closed, pinging.closed]).then(() => true), new Promise<false>((r) => setTimeout(() => r(false), 3000))]);
    expect(closedInTime).toBe(true);
    expect(idle.session.open).toBe(false);
    expect(pinging.session.open).toBe(false);
    await new Promise((r) => setTimeout(r, 120));
    expect(live.session.open).toBe(true);
    expect((await live.request('ping')).result).toEqual({});
    live.socket.destroy();
  });

  it('bytes that came with the upgrade request (head) are read first', async () => {
    const svc = await services();
    const p = pipe(svc);
    p.session.push(Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: 'h', method: 'ping' })}\n`));
    for (let i = 0; i < 10 && !p.response('h'); i++) await tick();
    expect(p.response('h')).toEqual({ jsonrpc: '2.0', id: 'h', result: {} });
    p.socket.destroy();
  });
});

describe('(agent compiles) each session is a consumer of its own (spec §5.6: one turn per MCP session)', () => {
  it('every session gets a key mcp:<n> of its own; its waits and requests use it; closing forgets it', async () => {
    const svc = await services();
    const a = pipe(svc);
    const b = pipe(svc);
    expect(a.session.consumer).toMatch(/^mcp:\d+$/);
    expect(b.session.consumer).toMatch(/^mcp:\d+$/);
    expect(a.session.consumer).not.toBe(b.session.consumer);
    await a.init('claude-code');
    await b.init('codex-mcp-client');
    const ev = svc.bridge.enqueue({ type: 'message', text: 'make it pink and compile', instructions: 'do it' });
    expect((await a.request('tools/call', toolCall('wait_for_event', { timeout_s: 1 }))).result.structuredContent.id).toBe(ev.id);
    expect(svc.bridge.turn(a.session.consumer)?.messageId).toBe(ev.id);
    // B's wait (a poll) leaves A's turn open; A's request succeeds
    expect((await b.request('tools/call', toolCall('wait_for_event', { timeout_s: 0 }))).result.structuredContent.type).toBe('timeout');
    const ok = await a.request('tools/call', toolCall('compile_request', { reason: 'Made it pink' }));
    expect(ok.result.isError).toBeFalsy();
    expect(ok.result.structuredContent.compile).toMatchObject({ requestedBy: 'agent', requestReason: 'Made it pink', requestMessage: 'make it pink and compile' });
    // B has no turn: refused, and the hint names A's compile
    const refused = await b.request('tools/call', toolCall('compile_request', {}));
    expect(refused.result).toMatchObject({
      isError: true,
      structuredContent: { status: 409, error: "you can request a compile only while you handle the artist's message that asks for one", hint: `Compile ${ok.result.structuredContent.compile.id} the agent requested is on its way — tell the artist it is coming.` },
    });
    a.socket.push(null);
    await a.closed;
    expect(svc.bridge.turn(a.session.consumer)).toBeNull();
    b.socket.destroy();
    await b.closed;
    await svc.compiles.close();
  });

  it('a wait_for_event whose call was cancelled after it took a compile event: the event goes back while its compile is queued; dropped when the compile was cancelled after the hand-over (spec §5.6)', async () => {
    const svc = await services();
    const p = pipe(svc);
    await p.init('claude-code');
    const x = (await svc.ops.requestCompile(undefined, { by: 'user' })).compile.id;
    const queued = () => svc.bridge.peek().map((e) => (e.type === 'compile' || e.type === 'cancel' ? `${e.type} ${e.compileId}` : e.type));
    for (let i = 0; i < 200 && queued().length === 0; i++) await tick();
    expect(queued()).toEqual([`compile ${x}`]);
    /** wait_for_event takes the event; its value is held until `between` ran and the call was cancelled. */
    const takenThenCancelled = async (id: string, between: () => Promise<void>): Promise<void> => {
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      let taken = false;
      const real = svc.bridge.wait.bind(svc.bridge);
      const spy = vi.spyOn(svc.bridge, 'wait').mockImplementationOnce((ms, opts) => {
        const w = real(ms, opts);
        return { ...w, promise: w.promise.then(async (e) => ((taken = true), await held, e)) };
      });
      try {
        p.send({ jsonrpc: '2.0', id, method: 'tools/call', params: toolCall('wait_for_event', { timeout_s: 5 }) });
        for (let i = 0; i < 200 && !taken; i++) await tick();
        expect(taken, 'the call took the event').toBe(true);
        expect(svc.bridge.compileDelivered(x)).toBe(true);
        await between();
        p.feed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'user-cancel' } });
        release();
        for (let i = 0; i < 10; i++) await tick();
        expect(p.response(id), 'nothing is sent for a cancelled call').toBeUndefined();
      } finally {
        release();
        spy.mockRestore();
      }
    };
    await takenThenCancelled('w1', async () => undefined);
    expect(queued()).toEqual([`compile ${x}`]); // still queued: back at the front
    expect(svc.bridge.compileDelivered(x)).toBe(false);
    await takenThenCancelled('w2', async () => {
      // the artist cancels X after the hand-over, as POST /api/compile/cancel does: its event was not queued, so a cancel event follows
      expect(await svc.compiles.cancel(x, { onCancelled: () => void svc.bridge.removeEvents((e) => e.type === 'compile' && e.compileId === x) })).toBe(true);
      svc.bridge.compileEnded(x);
      svc.bridge.enqueue({ type: 'cancel', compileId: x, instructions: 'cancelled' });
    });
    expect(queued()).toEqual([`cancel ${x}`]); // no stale compile event ahead of its cancel
    expect(svc.bridge.compileDelivered(x)).toBe(false);
    expect(svc.bridge.workingOn(p.session.consumer)).toBeNull();
    p.socket.destroy();
    await p.closed;
    await svc.compiles.close();
  });
});
