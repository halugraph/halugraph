/**
 * *(tracked prompts, spec §6.7)* The stored conversation over HTTP and MCP against a real temp project and a fake store:
 * the three routes and their refusals, `keep`, the save, hello in both dialects, and the marker test — a left-out word is
 * in no stored entry and in no compile.json, whichever way the agent repeats it. The store itself: conversation.test.ts;
 * the bridge's rules: bridgeConversation.test.ts; a whole server with the real store: conversationServer.test.ts.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { ConversationEntry } from '../shared/conversation';
import type { AgentCli, AgentEvent, ConversationState, ProjectInfo } from '../shared/types';
import { HALUGRAPH_VERSION } from '../shared/version';
import { AgentBridge } from './bridge';
import { ConversationStore } from './conversation';
import { CompileManager, compilePaths } from './compiles';
import { Git } from './git';
import { createAgentOps, createApp, type AgentOps, type ConversationAccess } from './http';
import { initProject } from './init';
import { HELLO_CONVERSATION_LINE, LEFT_OUT_NOTE } from './instructions';
import type { JsonObject, RequestContext } from './mcp/protocol';
import { halugraphTools, type McpServices } from './mcp/tools';
import { StoreError } from './paths';
import { ProjectStore } from './store';
import { testSocketPath } from './testSocket';
import { removeTree } from './testSpawn';

const MARK = 'zanzibar';

class FakeStore extends EventEmitter implements ConversationAccess {
  entries: ConversationEntry[] = [];
  choice: ConversationState['choice'] = 'on';
  noRepository = false;
  flushes = 0;
  onFlush: () => Promise<void> = async () => undefined;
  add(e: ConversationEntry): boolean {
    if (this.choice !== 'on') return false;
    this.entries.push(e);
    return true;
  }
  state(): ConversationState {
    return { choice: this.choice, files: this.entries.length ? 1 : 0 };
  }
  async duringCommit<T>(commit: () => Promise<T>): Promise<T> {
    this.flushes++;
    await this.onFlush();
    return commit();
  }
  async setStore(on: boolean): Promise<void> {
    if (this.noRepository) throw new StoreError(409, 'no git repository', 'Run git init.');
    this.choice = on ? 'on' : 'off';
  }
  async page() {
    return { entries: this.choice === 'on' ? this.entries : [], more: false };
  }
  async fresh(): Promise<ConversationEntry[]> {
    return this.choice === 'on' ? this.entries.slice(-12) : [];
  }
  async remove(id: string, before?: (found: ConversationEntry[]) => Promise<void>) {
    const removed = this.entries.filter((e) => e.id === id);
    await before?.(removed);
    this.entries = this.entries.filter((e) => e.id !== id);
    return { removed, files: removed.length ? ['agents/conversation/x.md'] : [] };
  }
  async removeAll(before?: () => Promise<void>) {
    await before?.();
    const files = this.entries.length ? ['agents/conversation/x.md', 'agents/conversation/y.md'] : [];
    this.entries = [];
    return { files };
  }
}

interface Reply {
  status: number;
  body: any;
}
type Target = { socketPath: string } | { host: string; port: number };

function call(target: Target, method: string, urlPath: string, body: unknown, headers: Record<string, string>): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = http.request({ ...target, method, path: urlPath, headers: { ...headers, ...(data ? { 'content-type': 'application/json', 'content-length': String(data.length) } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

let env: NodeJS.ProcessEnv;
beforeAll(async () => {
  const home = await tmp('hlg-convroutes-home-');
  await fsp.writeFile(path.join(home, 'gitconfig'), '');
  env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', HOME: home, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE']) delete env[k];
});

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
});

async function setup(opts: { conversation?: boolean; real?: (root: string, git: Git) => ConversationStore } = {}) {
  const root = path.join(await tmp('hlg conv ü-'), 'my project ✨');
  await initProject(root, { name: 'Conv ✨', git: { env } });
  const git = new Git(root, { env });
  const store = new ProjectStore(root);
  const compiles = new CompileManager(root, store, git);
  await compiles.load();
  const fake = new FakeStore();
  const real = opts.real?.(root, git);
  await real?.load();
  const bridge = new AgentBridge({ root, record: (e) => (real ?? fake).add(e) });
  let port = 0;
  const info = (): ProjectInfo => ({
    root,
    hlg: { halugraph: HALUGRAPH_VERSION, name: 'Conv ✨', description: '', main: 'main' },
    version: HALUGRAPH_VERSION,
    url: `http://127.0.0.1:${port}/`,
    previewBaseUrl: `http://127.0.0.1:${port + 1}/preview/`,
    socket: null,
    pid: process.pid,
  });
  const conversation = opts.conversation === false ? {} : { conversation: (real ?? fake) as ConversationAccess };
  const ops = createAgentOps({ root, store, compiles, bridge, info, ...conversation });
  const terminals: { id: string; running: boolean; agent?: AgentCli }[] = [];
  const session = (t?: (typeof terminals)[number]) => t && { ...t, info: () => t };
  const app = createApp({ terminals: { access: { token: 'x', manager: { list: () => terminals, get: (id: string) => session(terminals.find((t) => t.id === id)) } } } as never, root, store, git, compiles, bridge, info, ops, uiDir: null, onShutdown: () => undefined, security: { host: '127.0.0.1', port: () => port }, ...conversation });
  const tcp = http.createServer(app);
  await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', r));
  port = (tcp.address() as { port: number }).port;
  const socket = testSocketPath(path.dirname(root), 's');
  const unix = http.createServer(app);
  await new Promise<void>((r) => unix.listen(socket, r));
  closers.push(async () => {
    await compiles.close();
    bridge.dispose();
    for (const s of [tcp, unix]) {
      s.closeAllConnections();
      await new Promise<void>((r) => s.close(() => r()));
    }
  });
  const ui = (method: string, url: string, body?: unknown) => call({ host: '127.0.0.1', port }, method, url, body, {});
  const agent = (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => call({ socketPath: socket }, method, url, body, { 'x-halugraph-client': 'agent', ...headers });
  return { terminals, root, git, compiles, bridge, ops, fake, ui, agent, store, info };
}
type Harness = Awaited<ReturnType<typeof setup>>;

async function ok(p: Promise<Reply>): Promise<any> {
  const res = await p;
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

describe('the name of an agent on the command-line client (spec §6.4)', () => {
  it.each([
    ['in its agent terminal: the program, not what it says', { id: 't1', running: true, agent: 'opencode' as const }, 't1', 'OpenCode'],
    ['in a plain shell of halugraph: what it says', { id: 't1', running: true }, 't1', 'Claude Code'],
    ['from a terminal that ended: what it says', { id: 't1', running: false, agent: 'opencode' as const }, 't1', 'Claude Code'],
    ['outside halugraph, while an agent terminal runs: what it says', { id: 't1', running: true, agent: 'opencode' as const }, undefined, 'Claude Code'],
  ])('%s', async (_what, terminal, from, name) => {
    const h = await setup();
    h.terminals.push(terminal);
    const hello = await ok(h.agent('POST', '/api/agent/hello', { name: 'Claude Code' }, from === undefined ? {} : { 'x-halugraph-terminal': from }));
    expect(h.bridge.presence().name).toBe(name);
    expect(hello.instructions).toContain(name === 'OpenCode' ? '(bash tool timeout 600000 ms)' : '(Bash tool timeout 600000 ms)');
  });

  it('in an agent terminal used again after its program ended: another name than the first is another program', async () => {
    const h = await setup();
    h.terminals.push({ id: 't1', running: true, agent: 'opencode' }, { id: 't2', running: true, agent: 'claude' });
    const hello = async (id: string, name?: string) => {
      const { instructions } = await ok(h.agent('POST', '/api/agent/hello', name === undefined ? {} : { name }, { 'x-halugraph-terminal': id }));
      return { name: h.bridge.presence().name, instructions };
    };
    expect((await hello('t1', 'Claude Code')).name).toBe('OpenCode'); // copied from an example
    expect((await hello('t1', 'Claude Code')).name).toBe('OpenCode'); // … and again after a restart of its loop
    expect((await hello('t2', 'Claude Code')).name).toBe('Claude Code');
    const codex = await hello('t2', 'Codex');
    expect(codex.name).toBe('Codex');
    expect(codex.instructions).toContain('wait --timeout 280');
    expect((await hello('t2', 'Claude Code')).name).toBe('Claude Code');
    expect((await hello('t1')).name).toBe('OpenCode');
  });
});

/** The agent's calls of one transport. */
interface Agent {
  name: string;
  wait(): Promise<AgentEvent>;
  events(): Promise<void>;
  notify(message: string): Promise<void>;
  /** Blocks until the UI answered; resolves with what the agent read. */
  ask(question: string): Promise<any>;
  /** Opens the question and goes on. */
  askLater(question: string): Promise<string>;
  /** Looks at a dialog by its id. */
  read(id: string): Promise<any>;
  compile(reason: string): Promise<string>;
  build(id: string): Promise<void>;
  taskStart(title: string, compileId?: string): Promise<{ id: string; instructions: string }>;
  taskShow(id: string): Promise<string>;
  taskEnd(id: string, text: string): Promise<void>;
}

function cliAgent(h: Harness): Agent {
  const post = (url: string, body: unknown) => ok(h.agent('POST', url, body));
  return {
    name: 'cli',
    wait: () => post('/api/agent/wait', { timeout: 0 }),
    events: async () => void (await ok(h.agent('GET', '/api/agent/events'))),
    notify: async (message) => void (await post('/api/agent/notify', { message })),
    ask: (q) => post('/api/dialogs', { title: 'Q', markdown: q, input: {}, wait: 10 }),
    askLater: async (q) => (await post('/api/dialogs', { title: 'Q', markdown: q, input: {} })).dialog.id,
    read: (id) => ok(h.agent('GET', `/api/dialogs/${id}?wait=0`)),
    compile: async (reason) => (await post('/api/compile/request', { reason })).compile.id,
    build: async (id) => void (await post('/api/compile/start', { id })),
    taskStart: async (title, compileId) => {
      const r = await post('/api/agent/tasks', { title, compileId });
      return { id: r.task.id, instructions: r.instructions };
    },
    taskShow: async (id) => (await ok(h.agent('GET', `/api/agent/tasks/${id}`))).instructions,
    taskEnd: async (id, text) => void (await post(`/api/agent/tasks/${id}`, { text, state: 'done' })),
  };
}

function mcpAgent(h: Harness): Agent {
  const services: McpServices = { root: h.root, info: h.info, bridge: h.bridge, store: h.store, compiles: h.compiles, ops: h.ops };
  const tools = halugraphTools(services, { waitCapSeconds: () => 10, greeted: () => undefined, clientInfo: () => undefined, isOpen: () => true, consumer: 'mcp:77' });
  const ctx = (): RequestContext => ({ signal: new AbortController().signal, hasProgressToken: false, meta: {}, progress: () => undefined, onDropped: () => undefined });
  const run = async (name: string, args: JsonObject = {}): Promise<any> => {
    const r = await tools.find((t) => t.name === name)!.call(args, ctx());
    expect(r.isError, JSON.stringify(r.structuredContent)).toBeFalsy();
    return r.structuredContent;
  };
  return {
    name: 'mcp',
    wait: () => run('wait_for_event', { timeout_s: 0 }),
    events: async () => void (await run('list_events')),
    notify: async (message) => void (await run('notify', { message })),
    ask: (question) => run('ask_user', { question }),
    askLater: async (q) => (await run('show_dialog', { title: 'Q', markdown: q, input: true, wait: false })).dialog.id,
    read: (id) => run('dialog_wait', { id, timeout_s: 0 }),
    compile: async (reason) => (await run('compile_request', { reason })).compile.id,
    build: async (id) => void (await run('compile_start', { id })),
    taskStart: async (title, compileId) => {
      const r = await run('task_start', { title, ...(compileId ? { compile_id: compileId } : {}) });
      return { id: r.task.id, instructions: r.instructions };
    },
    taskShow: async (id) => (await run('task_show', { id })).instructions,
    taskEnd: async (id, text) => void (await run('task_update', { id, text, state: 'done' })),
  };
}

const message = async (h: Harness, text: string, extra: object = {}): Promise<AgentEvent> => (await ok(h.ui('POST', '/api/agent/message', { text, ...extra }))).event;
const compileJson = (h: Harness, id: string): Promise<string> => fsp.readFile(path.join(h.root, compilePaths(id).root, 'compile.json'), 'utf8');

async function answerOpen(h: Harness, body: object): Promise<string> {
  await vi.waitFor(() => expect(h.bridge.openDialogs()).toHaveLength(1));
  const { id } = h.bridge.openDialogs()[0];
  await ok(h.ui('POST', `/api/dialogs/${id}/answer`, { action: h.bridge.openDialogs()[0].actions[0], ...body }));
  return id;
}

it("(chat first) view: 'chat' is not in the stored conversation", async () => {
  const h = await setup();
  expect(await message(h, 'a metronome', { view: 'chat' })).toMatchObject({ view: 'chat' });
  await message(h, 'a metronome');
  const [chat, full] = h.fake.entries;
  expect(Object.keys(chat).sort()).toEqual(Object.keys(full).sort());
});

describe.each([['cli', cliAgent] as const, ['mcp', mcpAgent] as const])('a left-out word is stored nowhere (%s)', (_name, agentOf) => {
  it('a message: notify, a blocked and an unblocked ask, a task, a compile and the notify after building it; the next message is stored', async () => {
    const h = await setup();
    const a = agentOf(h);
    expect((await message(h, `use ${MARK}`, { keep: false })).instructions.endsWith(LEFT_OUT_NOTE)).toBe(true);
    const event = await a.wait();
    expect(event).toMatchObject({ type: 'message', keep: false });
    expect(event.instructions.endsWith(LEFT_OUT_NOTE)).toBe(true);
    await a.notify(MARK);
    const asked = a.ask(MARK);
    await answerOpen(h, { text: MARK });
    await asked;
    const later = await a.askLater(MARK);
    const task = await a.taskStart(MARK);
    expect((await a.taskShow(task.id)).endsWith(LEFT_OUT_NOTE)).toBe(true);
    const compile = await a.compile(MARK);
    expect(h.bridge.getState().log.some((l) => l.source === 'server' && l.text.includes(MARK))).toBe(true); // in memory only
    const json = await compileJson(h, compile);
    expect(json).not.toContain('requestMessage');
    expect(json).not.toContain('requestReason');

    const built = await a.wait();
    expect(built).toMatchObject({ type: 'compile', compileId: compile });
    expect(built.instructions.endsWith(LEFT_OUT_NOTE)).toBe(true);
    await a.build(compile);
    await a.notify(MARK);
    await a.wait(); // idle: the task is still open
    await a.notify(MARK);
    await a.taskEnd(task.id, MARK);
    expect((await a.wait()).type).toBe('task');
    await a.notify(MARK);
    await ok(h.ui('POST', `/api/dialogs/${later}/answer`, { action: 'OK', text: MARK }));
    expect((await a.wait()).type).toBe('answer');
    await a.notify(MARK);

    await message(h, 'an ordinary one');
    expect((await a.wait()).instructions).not.toContain(LEFT_OUT_NOTE);
    await a.notify('an ordinary reply');
    expect(h.fake.entries.map((e) => `${e.from}:${e.text}`)).toEqual(['user:an ordinary one', 'agent:an ordinary reply']);
    expect(await compileJson(h, compile)).not.toContain(MARK);
  });

  it('an answer to a stored question: blocked and unblocked; its turn’s compile quotes neither', async () => {
    const h = await setup();
    const a = agentOf(h);
    await message(h, 'connect it');
    await a.wait();
    const asked = a.ask('which password?');
    await answerOpen(h, { text: MARK, keep: false });
    const read = await asked;
    expect(JSON.stringify(read)).toContain(LEFT_OUT_NOTE);
    await a.notify(MARK);
    const json = await compileJson(h, await a.compile(MARK));
    expect(json).not.toContain('requestMessage');
    expect(json).not.toContain(MARK);
    await a.wait();
    await a.wait();
    await a.notify('free again');

    const id = await a.askLater('and the user name?');
    await ok(h.ui('POST', `/api/dialogs/${id}/answer`, { action: 'OK', text: MARK, keep: false }));
    await a.events(); // the agent looks before it takes
    await a.notify(MARK);
    expect(await a.wait()).toMatchObject({ type: 'answer', keep: false });
    await a.notify(MARK);
    await a.wait();
    expect(await a.read(id)).toMatchObject({ dialog: { state: 'answered' }, hint: LEFT_OUT_NOTE });
    await a.notify(MARK);
    expect(h.fake.entries.map((e) => `${e.from}:${e.text}`)).toEqual(['user:connect it', 'question:which password?', 'agent:free again', 'question:and the user name?']);
  });
});

describe('requestMessage and the choice', () => {
  it.each([
    ['on', true],
    ['unset', true],
    ['off', false],
  ] as const)('%s → written: %s; the reason always', async (choice, written) => {
    const h = await setup();
    h.fake.choice = choice;
    const a = cliAgent(h);
    await message(h, 'add a reverb');
    await a.wait();
    const record = JSON.parse(await compileJson(h, await a.compile('added it')));
    expect(record.requestMessage).toBe(written ? 'add a reverb' : undefined);
    expect(record.requestReason).toBe('added it');
  });
});

describe('a message sent while storing was off', () => {
  it('is in no compile.json, also when storing is on by then; the next one is', async () => {
    const h = await setup();
    const a = cliAgent(h);
    await ok(h.ui('POST', '/api/conversation', { store: false }));
    await message(h, `private ${MARK}`);
    await a.wait();
    await ok(h.ui('POST', '/api/conversation', { store: true }));
    expect(await compileJson(h, await a.compile('r'))).not.toContain('requestMessage');
    await message(h, 'an open one');
    while ((await a.wait()).type !== 'message');
    expect(JSON.parse(await compileJson(h, await a.compile('r'))).requestMessage).toBe('an open one');
  });
});

describe('a message sent before the user chose', () => {
  it('is quoted while nobody chose; once the user stores, never, also when that comes during the request', async () => {
    const h = await setup();
    const a = cliAgent(h);
    h.fake.choice = 'unset';
    await message(h, `early ${MARK}`);
    await a.wait();
    expect(JSON.parse(await compileJson(h, await a.compile('r'))).requestMessage).toBe(`early ${MARK}`);
    const release: { now?: () => void } = {};
    const saving = h.store.withSaveLock(() => new Promise<void>((r) => (release.now = r)));
    const asking = a.compile('r');
    await new Promise((r) => setTimeout(r, 100)); // the request waits for the save
    await ok(h.ui('POST', '/api/conversation', { store: true }));
    release.now!();
    await saving;
    expect(await compileJson(h, await asking)).not.toContain(MARK);
    expect(await compileJson(h, await a.compile('r'))).not.toContain(MARK);
    await message(h, 'a later one');
    while ((await a.wait()).type !== 'message');
    expect(JSON.parse(await compileJson(h, await a.compile('r'))).requestMessage).toBe('a later one');
  });
});

describe('the terminal of a command-line agent', () => {
  it('its header counts only for a terminal that runs', async () => {
    const h = await setup();
    const seen = vi.spyOn(h.bridge, 'touch');
    h.terminals.push({ id: 't1-abcdef', running: true }, { id: 't2-abcdef', running: false });
    await message(h, MARK, { keep: false });
    const wait = (terminal: string) => ok(h.agent('POST', '/api/agent/wait', { timeout: 0 }, { 'x-halugraph-terminal': terminal }));
    await wait('t2-abcdef');
    h.bridge.terminalEnded('t2-abcdef');
    expect(h.bridge.anyLeftOut()).toBe(true);
    await message(h, MARK, { keep: false });
    await wait('t1-abcdef');
    expect(seen.mock.calls.map(([from]) => from)).toEqual([{ consumer: 'cli' }, { consumer: 'cli', terminal: 't1-abcdef' }]);
    h.bridge.terminalEnded('t1-abcdef');
    expect(h.bridge.anyLeftOut()).toBe(false);
  });
});

describe('the routes', () => {
  it('all three refuse the agent socket; without a store they are unknown', async () => {
    const h = await setup();
    h.fake.choice = 'unset';
    for (const [method, url, body] of [
      ['GET', '/api/conversation', undefined],
      ['POST', '/api/conversation', { store: true }],
      ['POST', '/api/conversation/delete', { all: true }],
    ] as const) {
      expect(await h.agent(method, url, body)).toMatchObject({ status: 403, body: { error: expect.any(String), hint: expect.any(String) } });
    }
    expect(h.fake.choice).toBe('unset');
    const bare = await setup({ conversation: false });
    expect((await bare.ui('GET', '/api/conversation')).status).toBe(404);
    expect(await ok(bare.ui('GET', '/api/state'))).not.toHaveProperty('conversation');
  });

  it('GET: the page; POST {store}: the choice, in the state too; bad input 400, no repository 409', async () => {
    const h = await setup();
    await message(h, 'hi', { context: { graph: 'main' }, origin: 'review' });
    const page = await ok(h.ui('GET', '/api/conversation'));
    expect(page).toMatchObject({ more: false, entries: [{ from: 'user', text: 'hi', context: { graph: 'main' }, origin: 'review' }] });
    expect(await ok(h.ui('POST', '/api/conversation', { store: false }))).toEqual({ conversation: { choice: 'off', files: 1 } });
    expect((await ok(h.ui('GET', '/api/state'))).conversation).toEqual({ choice: 'off', files: 1 });
    expect(await ok(h.ui('GET', '/api/conversation'))).toEqual({ entries: [], more: false });
    for (const store of [undefined, null, 'yes', 1]) expect((await h.ui('POST', '/api/conversation', { store })).status).toBe(400);
    h.fake.noRepository = true;
    expect((await h.ui('POST', '/api/conversation', { store: true })).status).toBe(409);
  });

  it('`keep`: only false, null or nothing; a refused message or answer changes nothing', async () => {
    const h = await setup();
    for (const keep of [true, 0, '', 'false', {}]) expect((await h.ui('POST', '/api/agent/message', { text: 'x', keep })).status).toBe(400);
    expect([h.bridge.pendingEvents, h.fake.entries.length]).toEqual([0, 0]);
    expect(await message(h, 'x', { keep: null })).not.toHaveProperty('keep');
    const d = h.bridge.createDialog({ title: 'q', markdown: '' });
    expect((await h.ui('POST', `/api/dialogs/${d.id}/answer`, { action: 'OK', keep: true })).status).toBe(400);
    expect(h.bridge.openDialogs()).toHaveLength(1);
    await ok(h.ui('POST', `/api/dialogs/${d.id}/answer`, { action: 'OK', text: 'y', keep: null }));
    expect(h.fake.entries.map((e) => e.from)).toEqual(['user', 'question', 'answer']);
  });

  it('the UI reading a dialog or the queue leaves nobody out', async () => {
    const h = await setup();
    const d = h.bridge.createDialog({ title: 'q', markdown: '' });
    await ok(h.ui('POST', `/api/dialogs/${d.id}/answer`, { action: 'OK', text: MARK, keep: false }));
    await ok(h.ui('GET', `/api/dialogs/${d.id}`));
    await ok(h.ui('GET', '/api/agent/events'));
    expect(h.bridge.anyLeftOut()).toBe(false);
    await ok(h.agent('GET', `/api/dialogs/${d.id}`));
    expect(h.bridge.anyLeftOut()).toBe(true);
  });

  it('delete one: the store, the live log, requestMessage; a commit that held it; unknown 404; both or neither 400', async () => {
    const h = await setup();
    const forgotten: (string | null)[] = [];
    vi.spyOn(h.compiles, 'forgetRequestMessage').mockImplementation(async (line, changed) => {
      forgotten.push(line);
      if (line === 'secret') changed!.add('agents/compiles/c/compile.json');
      return [];
    });
    const asked: string[][] = [];
    const committed = vi.spyOn(h.git, 'everCommitted').mockImplementation(async (files) => {
      asked.push([...files]);
      return false;
    });
    await message(h, '\n secret \nmore');
    const { id } = h.fake.entries[0];
    expect(await ok(h.ui('POST', '/api/conversation/delete', { id }))).toEqual({ deleted: 1, inHistory: false });
    expect(forgotten).toEqual(['secret']);
    expect(asked).toEqual([['agents/conversation/x.md', 'agents/compiles/c/compile.json']]);
    expect(h.bridge.getState().log).toEqual([]);
    expect(await h.ui('POST', '/api/conversation/delete', { id })).toMatchObject({ status: 404, body: { error: expect.any(String), hint: expect.any(String), inHistory: false } });
    expect(asked.at(-1)).toEqual(['agents/conversation']); // the folder: no file names it any more

    committed.mockRejectedValue(new Error('git failed'));
    h.fake.entries.push({ id: 'n-old', from: 'agent', at: '2026-01-01T00:00:00.000Z', text: 'restored' });
    expect(await ok(h.ui('POST', '/api/conversation/delete', { id: 'n-old' }))).toEqual({ deleted: 1, inHistory: true });
    // an entry without words has no first line: never "every requestMessage"
    h.fake.entries.push({ id: 'log-old', from: 'user', at: '2026-01-01T00:00:00.000Z', text: ' ' });
    await ok(h.ui('POST', '/api/conversation/delete', { id: 'log-old' }));
    expect(forgotten).toEqual(['secret']);

    for (const body of [{}, { id: 'a', all: true }, { all: false }, { id: 5 }, { id: '' }, { all: 'yes' }]) expect((await h.ui('POST', '/api/conversation/delete', body)).status, JSON.stringify(body)).toBe(400);
  });

  it('delete an entry whose file is gone: 404, and the live line goes all the same', async () => {
    const h = await setup();
    await message(h, 'x');
    const [{ id }] = h.fake.entries.splice(0);
    vi.spyOn(h.git, 'everCommitted').mockResolvedValue(true);
    expect(await h.ui('POST', '/api/conversation/delete', { id })).toMatchObject({ status: 404, body: { inHistory: true } });
    expect(h.bridge.getState().log).toEqual([]);
  });

  it('delete all: the files, every requestMessage, the live entries; what was never stored stays', async () => {
    const h = await setup();
    const forget = vi.spyOn(h.compiles, 'forgetRequestMessage').mockResolvedValue([]);
    vi.spyOn(h.git, 'everCommitted').mockResolvedValue(true);
    await message(h, 'a');
    await message(h, 'left', { keep: false });
    h.bridge.notify({ message: 'n' });
    expect(await ok(h.ui('POST', '/api/conversation/delete', { all: true }))).toEqual({ deleted: 2, inHistory: true });
    expect(forget.mock.calls.map(([line]) => line)).toEqual([null]);
    const s = h.bridge.getState();
    expect([s.log.map((l) => l.text), s.notifications]).toEqual([['left'], []]);
    expect(await ok(h.ui('POST', '/api/conversation/delete', { all: true }))).toEqual({ deleted: 0, inHistory: true });
  });

  it('a delete that fails takes nothing out of the live conversation; the next try finds it', async () => {
    const h = await setup();
    await message(h, 'x');
    const [{ id }] = h.fake.entries;
    vi.spyOn(h.git, 'everCommitted').mockResolvedValue(false);
    const live = () => h.bridge.getState().log.map((l) => [l.text, l.stored]);
    for (const [method, body] of [['remove', { id }], ['removeAll', { all: true }]] as const) {
      const failing = vi.spyOn(h.fake, method).mockRejectedValue(new StoreError(409, 'not a normal folder'));
      expect((await h.ui('POST', '/api/conversation/delete', body)).status).toBe(409);
      expect(live()).toEqual([['x', true]]);
      failing.mockRestore();
    }
    // a compile record cannot be written: nothing is cut out of the files
    const records = vi.spyOn(h.compiles, 'forgetRequestMessage').mockRejectedValueOnce(new Error('EACCES'));
    vi.spyOn(console, 'error').mockImplementationOnce(() => undefined);
    expect((await h.ui('POST', '/api/conversation/delete', { id })).status).toBe(500);
    expect(live()).toEqual([['x', true]]);
    expect(h.fake.entries).toHaveLength(1);
    records.mockResolvedValue([]);
    const asked = vi.spyOn(h.git, 'everCommitted');
    expect(await ok(h.ui('POST', '/api/conversation/delete', { id }))).toMatchObject({ deleted: 1 });
    expect(records.mock.calls.map(([line]) => line)).toEqual(['x', 'x']);
    expect(asked.mock.calls.at(-1)![0]).toContain('agents/conversation'); // the first try may have cut a file already
    expect(live()).toEqual([]);
  });

  it('a restored message: a compile record that cannot be written keeps the entry, and the next try finishes', async () => {
    const h = await setup();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const a = cliAgent(h);
    await message(h, MARK);
    await a.wait();
    const ids = [await a.compile('one'), await a.compile('two')];
    const [entry] = h.fake.entries;
    h.bridge.forget(entry.id); // as after a restart: the bridge does not know the message
    const commit = vi.spyOn(h.compiles as unknown as { commitChange(id: string): Promise<void> }, 'commitChange');
    commit.mockImplementation(async (id) => {
      if (id === ids[1]) throw new Error('EACCES');
      await fsp.writeFile(path.join(h.root, compilePaths(id).root, 'compile.json'), JSON.stringify(h.compiles.get(id)));
    });
    expect((await h.ui('POST', '/api/conversation/delete', { id: entry.id })).status).toBe(500);
    expect(h.fake.entries).toEqual([entry]);
    commit.mockRestore();
    const asked = vi.spyOn(h.git, 'everCommitted');
    expect(await ok(h.ui('POST', '/api/conversation/delete', { id: entry.id }))).toMatchObject({ deleted: 1 });
    for (const id of ids) {
      expect(await compileJson(h, id)).not.toContain(MARK);
      // also the record the first try cleaned: a commit may hold it
      expect(asked.mock.calls.at(-1)![0]).toContain(`${compilePaths(id).root}/compile.json`);
    }
    vi.mocked(console.error).mockRestore();
  });

  it('a message deleted while its turn is open is in no later compile.json', async () => {
    const h = await setup();
    vi.spyOn(h.compiles, 'forgetRequestMessage').mockResolvedValue([]);
    const a = cliAgent(h);
    await message(h, MARK);
    await a.wait();
    await ok(h.ui('POST', '/api/conversation/delete', { id: h.fake.entries[0].id }));
    expect(await compileJson(h, await a.compile('r'))).not.toContain(MARK);
  });

  it('a save waits for the queue first', async () => {
    const h = await setup();
    const file = path.join(h.root, 'agents', 'conversation.txt');
    h.fake.onFlush = async () => {
      await new Promise((r) => setTimeout(r, 30));
      await fsp.writeFile(file, 'queued');
    };
    const saved = await ok(h.ui('POST', '/api/save', { message: 'S' }));
    expect(h.fake.flushes).toBe(1);
    expect(saved.commit).toBeTruthy();
    expect(await h.git.tracked(['agents/conversation.txt'])).toHaveLength(1);
  });
});

describe('the real store on a disk that hangs', () => {
  it('a message is answered at once; a save waits 2 s at most and succeeds', async () => {
    const h = await setup({ real: (root, git) => new ConversationStore(root, git, { append: () => new Promise(() => undefined) }) });
    const t0 = performance.now();
    await message(h, 'hi');
    expect(performance.now() - t0).toBeLessThan(1500);
    expect(h.bridge.getState().log[0].stored).toBe(true);
    const t1 = performance.now();
    await ok(h.ui('POST', '/api/save', { message: 'S' }));
    const took = performance.now() - t1;
    expect(took).toBeGreaterThan(1900);
    expect(took).toBeLessThan(8000);
  }, 20_000);
});

describe('hello', () => {
  it('both dialects: at most 12 entries of 500 characters and one more line; without entries byte for byte the old answer', async () => {
    const h = await setup();
    for (const transport of ['cli', 'mcp'] as const) {
      h.fake.entries = [];
      const before = await h.ops.hello('A', transport);
      expect(before).not.toHaveProperty('conversation');
      h.fake.entries = Array.from({ length: 13 }, (_, i) => ({ id: `n-${i}`, from: 'agent' as const, at: `2026-01-01T00:00:${10 + i}.000Z`, text: i === 12 ? `${'x'.repeat(499)}😀` : `t${i}`, level: 'error' as const }));
      h.fake.entries[1] = { id: 'dlg-1', from: 'answer', at: '2026-01-01T00:00:11.000Z', text: '', title: 'Q', action: 'D' };
      const after = await h.ops.hello('A', transport);
      expect(after.conversation).toHaveLength(12);
      expect(after.conversation![0]).toEqual({ at: '2026-01-01T00:00:11.000Z', from: 'answer', title: 'Q', text: '', action: 'D' });
      expect(after.conversation![11]).toEqual({ at: '2026-01-01T00:00:22.000Z', from: 'agent', text: 'x'.repeat(499) });
      expect(after.instructions).toContain(`\n${HELLO_CONVERSATION_LINE}`);
      expect(after.instructions.replace(`\n${HELLO_CONVERSATION_LINE}`, '')).toBe(before.instructions);
      h.fake.choice = 'off';
      expect(await h.ops.hello('A', transport)).toEqual(before);
      h.fake.choice = 'on';
    }
  });
});

describe('(graphs by default) what the agent draws follows the conversation and the project (spec §6.2)', () => {
  const MAP = 'the map graph "maps/main"';
  const step2 = (text: string) => text.split('\n').find((l) => l.startsWith('2. '))!;

  it('a typed message names the map only while the conversation is stored; a left-out one asks for no drawing', async () => {
    const h = await setup();
    for (const [choice, maps] of [['on', true], ['off', false], ['unset', false]] as const) {
      h.fake.choice = choice;
      const ev = await message(h, 'an echo');
      for (const e of [ev, h.bridge.inDialect(ev, 'mcp')]) {
        expect(step2(e.instructions), choice).toContain('2. Work in graphs by default (AGENTS.md §5, process/graphs.md)');
        expect(step2(e.instructions).includes(MAP), choice).toBe(maps);
      }
    }
    h.fake.choice = 'on';
    const left = await message(h, 'an echo', { keep: false });
    for (const e of [left, h.bridge.inDialect(left, 'mcp')]) expect(step2(e.instructions)).toMatch(/^2\. The user left this message out of the stored conversation\..*change graphs only if it asks for that/);
  });

  it('an older project draws too: the rules are in the message, and hello says that they replace its AGENTS.md; no file changes', async () => {
    const h = await setup();
    const manual = path.join(h.root, 'AGENTS.md');
    const old = '# old manual\n';
    await fsp.writeFile(manual, old);
    for (const transport of ['cli', 'mcp'] as const) expect((await h.ops.hello('A', transport)).instructions).toContain('What the user wants goes into the graphs by default');
    const ev = await message(h, 'an echo');
    for (const e of [ev, h.bridge.inDialect(ev, 'mcp')]) expect(step2(e.instructions)).toMatch(/about 4 nodes or more.*this step replaces halugraph's own sentences in its §5 and §7 that graphs change only when a message asks\.$/);
    expect(await fsp.readFile(manual, 'utf8')).toBe(old);
  });

  it('a late answer is drawn, unless it, its question or its message is left out', async () => {
    const h = await setup();
    const a = cliAgent(h);
    const answered = async (body: object = {}) => {
      await a.askLater('Which echo?');
      await answerOpen(h, body);
      const ev = await a.wait();
      expect(ev.type).toBe('answer');
      return [ev.instructions, h.bridge.inDialect(ev, 'mcp').instructions].map((t) => t.includes('put it into the graphs as for a message'));
    };
    await message(h, 'an echo');
    await a.wait();
    expect(await answered()).toEqual([true, true]);
    expect(await answered({ keep: false })).toEqual([false, false]);
    await message(h, 'a secret', { keep: false });
    await a.wait();
    expect(await answered()).toEqual([false, false]);
  });
});
