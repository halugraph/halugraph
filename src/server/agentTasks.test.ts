/**
 * *(background tasks, spec §6.6)* `/api/agent/tasks` over HTTP against a real temp project: the calls, every row of the
 * error table with its hint, the task that ends with its compile, the races (two starts, a cancel during a start and
 * during an update, done against cancel), a worker reporting while the lead waits, the held compile, "add X and compile"
 * through a task, a restarted server, failing writes, and a run without tasks. State rules cell by cell: tasks.test.ts;
 * the queue: bridge.test.ts.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AgentEvent, AgentTask, LogEntry, ProjectInfo, ServerState } from '../shared/types';
import { HALUGRAPH_VERSION } from '../shared/version';
import { AgentBridge } from './bridge';
import { CompileManager, compilePaths } from './compiles';
import { Git } from './git';
import { createApp, createAgentOps, type AgentOps } from './http';
import { initProject } from './init';
import { cancelInstructions, taskInstructions, taskShowInstructions, taskStartedInstructions } from './instructions';
import { HeadTracker } from './state';
import { ProjectStore } from './store';
import { removeTree } from './testSpawn';

const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

let env: NodeJS.ProcessEnv;
beforeAll(async () => {
  const home = await tmp('hlg-tasks-home-');
  const cfg = path.join(home, 'gitconfig');
  await fsp.writeFile(cfg, '');
  env = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: home, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE']) delete env[k];
});

interface Reply {
  status: number;
  body: any;
}

interface Harness {
  root: string;
  compiles: CompileManager;
  bridge: AgentBridge;
  ops: AgentOps;
  ui(method: string, urlPath: string, body?: unknown): Promise<Reply>;
  agent(method: string, urlPath: string, body?: unknown): Promise<Reply>;
  /** Hold the next compile.json write until the returned function is called (with an error: it fails). */
  holdWrite(): (err?: Error) => void;
  close(): Promise<void>;
}

const harnesses: Harness[] = [];
afterAll(async () => {
  await Promise.all(harnesses.map((h) => h.close()));
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
});

async function setup(opts: { root?: string } = {}): Promise<Harness> {
  let root = opts.root;
  if (!root) {
    root = path.join(await tmp('hlg tasks ü-'), 'my project ✨');
    await initProject(root, { name: 'Tasks ✨', git: { env } });
    // the first version with `task`, whatever the template's is
    const client = path.join(root, 'tools', 'cmd', 'halugraph-client');
    await fsp.writeFile(client, (await fsp.readFile(client, 'utf8')).replace(/^CLIENT_VERSION = '[^']+'/m, "CLIENT_VERSION = '0.3.0'"));
  }
  const git = new Git(root, { env });
  const store = new ProjectStore(root);
  const compiles = new CompileManager(root, store, git);
  await compiles.load();
  const holds: Promise<Error | undefined>[] = [];
  const inner = compiles as unknown as { commitChange(id: string): Promise<void> };
  const commit = inner.commitChange.bind(compiles);
  inner.commitChange = async (id) => {
    const err = await holds.shift();
    if (err) throw err;
    return commit(id);
  };
  const bridge = new AgentBridge({ root });
  let port = 0;
  const info = (): ProjectInfo => ({
    root: root!,
    hlg: { halugraph: HALUGRAPH_VERSION, name: 'Tasks ✨', description: '', main: 'main' },
    version: HALUGRAPH_VERSION,
    url: `http://127.0.0.1:${port}/`,
    previewBaseUrl: `http://127.0.0.1:${port + 1}/preview/`,
    socket: null,
    pid: process.pid,
  });
  const ops = createAgentOps({ root, store, compiles, bridge, info });
  const app = createApp({ root, store, git, compiles, bridge, info, ops, uiDir: null, onShutdown: () => undefined, head: new HeadTracker(git), security: { host: '127.0.0.1', port: () => port } });
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as { port: number }).port;
  const call = async (method: string, urlPath: string, body: unknown, headers: Record<string, string>): Promise<Reply> => {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, { method, headers: { ...headers, ...(method === 'GET' ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const h: Harness = {
    root,
    compiles,
    bridge,
    ops,
    ui: (m, p, b) => call(m, p, b, {}),
    agent: (m, p, b) => call(m, p, b, { 'x-halugraph-client': 'agent' }),
    holdWrite() {
      let release!: (err?: Error) => void;
      holds.push(new Promise((r) => (release = r)));
      return release;
    },
    async close() {
      await compiles.close();
      bridge.dispose();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
  harnesses.push(h);
  return h;
}

async function until(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function ok(p: Promise<Reply>): Promise<any> {
  const res = await p;
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}
const refused = async (p: Promise<Reply>, status: number, error: string, hint: string): Promise<void> => {
  expect(await p).toEqual({ status, body: { error, hint } });
};

const wait = (h: Harness, timeout = 0): Promise<AgentEvent> => ok(h.agent('POST', '/api/agent/wait', { timeout }));
const f5 = async (h: Harness): Promise<string> => (await ok(h.ui('POST', '/api/compile', {}))).compile.id;
/** F5, and the lead receives the compile event. */
async function deliver(h: Harness): Promise<string> {
  const id = await f5(h);
  expect(await wait(h, 10)).toMatchObject({ type: 'compile', compileId: id });
  return id;
}
const start = async (h: Harness, body: Record<string, unknown>): Promise<AgentTask> => (await ok(h.agent('POST', '/api/agent/tasks', body))).task;
const update = (h: Harness, id: string, body: Record<string, unknown>): Promise<Reply> => h.agent('POST', `/api/agent/tasks/${id}`, body);
const tasks = async (h: Harness): Promise<AgentTask[]> => (await ok(h.agent('GET', '/api/agent/tasks'))).tasks;
const log = async (h: Harness): Promise<LogEntry[]> => ((await ok(h.ui('GET', '/api/state'))) as ServerState).log;
const done = (h: Harness, id: string, body: Record<string, unknown> = { status: 'failed', summary: 'no' }): Promise<Reply> => h.agent('POST', '/api/compile/done', { id, ...body });
async function build(h: Harness, id: string): Promise<void> {
  const dir = path.join(h.root, ...compilePaths(id).build.split('/'));
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'index.html'), '<!doctype html>');
}
/** Every compile over, the queue empty. */
async function reset(h: Harness): Promise<void> {
  for (const c of h.compiles.list()) if (c.state === 'queued' || c.state === 'running') await ok(done(h, c.id));
  for (const t of await tasks(h)) if (!t.finishedAt) await ok(h.ui('POST', `/api/agent/tasks/${t.id}/cancel`, {}));
  while ((await wait(h)).type !== 'timeout');
}

const ENDED = 'Nothing more to do. A background worker ends its turn; the lead goes on with its loop.';
const CANCELLED = 'Stop working on it now. A background worker ends its turn; the lead goes on with its loop.';

describe('the calls', () => {
  it('start, update, show, list and cancel of a task without a compile; the state carries it', async () => {
    const h = await setup();
    expect(await tasks(h)).toEqual([]);
    const { task, instructions } = await ok(h.agent('POST', '/api/agent/tasks', { title: ' Add a\nreverb ', kind: 'workflow' }));
    expect(task).toMatchObject({ title: 'Add a reverb', kind: 'workflow', state: 'running' });
    expect(instructions).toBe(taskStartedInstructions(task));
    expect(Object.keys(await ok(update(h, task.id, { text: 'Wrote the node; wiring next', progress: 0.5 })))).toEqual(['task']);
    const shown = await ok(h.agent('GET', `/api/agent/tasks/${task.id}`));
    expect(shown.task).toMatchObject({ text: 'Wrote the node; wiring next', progress: 0.5 });
    expect(shown.instructions).toBe(taskShowInstructions(shown.task));
    expect(await tasks(h)).toEqual([shown.task]);
    expect((await ok(h.ui('GET', '/api/state'))).tasks).toEqual([shown.task]);
    // the user cancels: one event, then nothing more to cancel, and the worker is told
    const cancelled = await ok(h.ui('POST', `/api/agent/tasks/${task.id}/cancel`, {}));
    expect(cancelled).toMatchObject({ cancelled: true, task: { state: 'cancelled' } });
    expect(await ok(h.ui('POST', `/api/agent/tasks/${task.id}/cancel`, {}))).toEqual({ ...cancelled, cancelled: false });
    await refused(update(h, task.id, { text: 'x' }), 409, `task ${task.id} was cancelled`, CANCELLED);
    expect(await wait(h)).toMatchObject({ type: 'task', taskId: task.id, state: 'cancelled', instructions: taskInstructions(cancelled.task) });
    expect((await wait(h)).type).toBe('timeout');
  });

  it('they count as agent activity; the user’s cancel does not', async () => {
    const h = await setup();
    const at = async () => (await ok(h.ui('GET', '/api/activity'))).lastAgentActivityAt;
    expect(await at()).toBeNull();
    await tasks(h);
    expect(await at()).not.toBeNull();
  });
});

describe('the error table: status, error, hint', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await setup();
  });
  afterEach(() => reset(h));

  it('bad input (nothing changes) and unknown tasks', async () => {
    const TITLE = 'Say in a few words what the task does, e.g. "Compile main".';
    for (const title of [undefined, '', ' \n', 7]) await refused(h.agent('POST', '/api/agent/tasks', { title }), 400, '"title" must be a non-empty string', TITLE);
    await refused(h.agent('POST', '/api/agent/tasks', { title: 'x', kind: 'robot' }), 400, '"kind" must be one of worker, workflow (got "robot")', 'Use one of: worker, workflow.');
    expect((await h.agent('POST', '/api/agent/tasks', { title: 'x', compileId: '' })).status).toBe(400);
    expect((await tasks(h)).filter((t) => !t.finishedAt)).toEqual([]);
    const { id } = await start(h, { title: 'x' });
    for (const text of [undefined, ' ']) await refused(update(h, id, { text }), 400, '"text" must be a non-empty string', 'One plain line: what you did and what comes next; for blocked: the question.');
    await refused(update(h, id, { text: 'x', state: 'paused' }), 400, '"state" must be one of running, blocked, done, failed, cancelled (got "paused")', 'Use one of: running, blocked, done, failed, cancelled.');
    for (const progress of [2, -1, '0.5']) await refused(update(h, id, { text: 'x', progress }), 400, '"progress" must be a number between 0 and 1', 'Pass progress as a fraction, e.g. 0.5.');
    expect((await tasks(h)).find((t) => t.id === id)!.text).toBeUndefined();
    const UNKNOWN = 'halugraph forgets its tasks when it restarts. For a compile: go on and finish it with compile done. Otherwise a background worker ends its turn with its result; the lead goes on with its loop.';
    for (const p of [update(h, 'task-0', { text: 'x' }), h.agent('GET', '/api/agent/tasks/task-0'), h.ui('POST', '/api/agent/tasks/task-0/cancel', {})]) await refused(p, 404, 'unknown task "task-0"', UNKNOWN);
  });

  it('another state after an end; the same one again is fine', async () => {
    const { id } = await start(h, { title: 'x' });
    const first = await ok(update(h, id, { text: 'finished', state: 'done' }));
    expect(await ok(update(h, id, { text: 'again', state: 'done' }))).toEqual(first);
    for (const state of ['running', 'blocked', 'failed', 'cancelled']) await refused(update(h, id, { text: 'x', state }), 409, `task ${id} has already ended (done)`, ENDED);
    expect(h.bridge.peek()).toHaveLength(1);
  });

  it('an open compile task: no end by update, no task cancel, no second compile task', async () => {
    const c = await deliver(h);
    const { id } = await start(h, { title: 'Compile main', compileId: c });
    for (const state of ['done', 'failed', 'cancelled']) {
      await refused(update(h, id, { text: 'x', state }), 409, `task ${id} builds compile ${c}`, `Finish it with compile done for ${c} (failed when it cannot be built); the task ends with it.`);
    }
    await refused(h.ui('POST', `/api/agent/tasks/${id}/cancel`, {}), 409, `task ${id} builds compile ${c}`, `Cancel compile ${c} instead.`);
    await refused(h.agent('POST', '/api/agent/tasks', { title: 'y', compileId: c }), 409, `task ${id} already builds compile ${c}`, 'Compiles run one at a time. If its agent no longer runs, start another one for the same task.');
    expect(h.compiles.get(c)!.state).toBe('running');
  });

  it('eight open tasks', async () => {
    for (let i = 0; i < 8; i++) await start(h, { title: `t${i}` });
    await refused(h.agent('POST', '/api/agent/tasks', { title: 'x' }), 409, '8 tasks are already open', 'Wait until one ends, or do this work yourself.');
  });

  it('a compile whose event has not arrived, an unknown, a cancelled and a finished one: refused, no task left, no event', async () => {
    const queued = await f5(h);
    await until(() => h.bridge.pendingEvents === 1, 'the compile event');
    await refused(h.agent('POST', '/api/agent/tasks', { title: 'x', compileId: queued }), 409, `the compile event of ${queued} has not reached you yet`, 'Wait for the next event: it hands you the compile.');
    expect(h.compiles.get(queued)!.state).toBe('queued');
    expect(await wait(h)).toMatchObject({ type: 'compile', compileId: queued }); // not held by the refused start
    await ok(done(h, queued));
    const same = async (id: string) => expect(await h.agent('POST', '/api/agent/tasks', { title: 'x', compileId: id })).toEqual(await h.agent('POST', '/api/compile/start', { id }));
    await same(queued);
    await same('20200101-000000');
    const cancelled = await deliver(h);
    await ok(h.ui('POST', '/api/compile/cancel', { id: cancelled }));
    await same(cancelled);
    expect((await tasks(h)).filter((t) => t.compileId !== undefined && !t.finishedAt)).toEqual([]);
    expect(h.bridge.peek().map((e) => e.type)).toEqual(['cancel']);
  });
});

describe('a task and its compile', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await setup();
  });
  afterEach(() => reset(h));

  it('the compile event says how to hand over; start starts the compile; the brief is the worker’s', async () => {
    const c = await f5(h);
    const event = await wait(h, 10);
    expect(event.instructions).toContain(`task start "Compile main" --compile ${c}`);
    const { id } = await start(h, { title: 'Compile main', compileId: c });
    expect(h.compiles.get(c)!.state).toBe('running');
    const { instructions } = await ok(h.agent('GET', `/api/agent/tasks/${id}`));
    expect(instructions).toContain(`Build compile ${c} of graph "main". Follow process/compile.md`);
    expect(instructions).toContain(`http://127.0.0.1:`); // the event's own context
    expect(h.ops.taskShow(id, 'mcp').instructions).toContain(`compile_done {"id":"${c}"`);
  });

  it('a second F5 is held; compile done ends the task with one event, delivered before it; a missing build keeps both open', async () => {
    const c = await deliver(h);
    const { id } = await start(h, { title: 'Compile main', compileId: c });
    const next = await f5(h);
    await until(() => h.bridge.pendingEvents === 1, 'the second compile event');
    expect((await wait(h)).type).toBe('timeout');
    const missing = await done(h, c, { status: 'succeeded', summary: 'x' });
    expect(missing.status).toBe(400);
    expect(h.compiles.get(c)!.state).toBe('running');
    expect((await tasks(h)).at(-1)).toMatchObject({ id, state: 'running' });
    expect((await wait(h)).type).toBe('timeout');

    const waiting = wait(h, 20);
    await until(() => h.bridge.waiting === 1, 'the lead’s wait');
    await build(h, c);
    await ok(done(h, c, { status: 'succeeded', summary: 'A pink synth' }));
    const event = await waiting;
    expect(event).toMatchObject({ type: 'task', taskId: id, state: 'done', text: 'A pink synth', compileId: c });
    expect((await tasks(h)).at(-1)).toMatchObject({ id, state: 'done', text: 'A pink synth' });
    await ok(done(h, c, { status: 'succeeded' })); // repeated: no second event
    expect(await wait(h)).toMatchObject({ type: 'compile', compileId: next });
    expect((await wait(h)).type).toBe('timeout');
    await refused(update(h, id, { text: 'x' }), 409, `task ${id} has already ended (done)`, ENDED);
  });

  it('compile done --failed → failed', async () => {
    const c = await deliver(h);
    const { id } = await start(h, { title: 'Compile main', compileId: c });
    await ok(done(h, c, { status: 'failed', summary: 'No App node' }));
    expect(await wait(h)).toMatchObject({ type: 'task', taskId: id, state: 'failed', text: 'No App node' });
  });

  it('the user cancels the compile: one cancel event that names the task, before the held compile, no task event', async () => {
    const c = await deliver(h);
    const { id } = await start(h, { title: 'Compile main', compileId: c });
    await ok(update(h, id, { text: 'Pink?', state: 'blocked' })); // its queued question is withdrawn
    const next = await f5(h);
    await until(() => h.bridge.pendingEvents === 2, 'the second compile event');
    expect((await ok(h.ui('POST', '/api/compile/cancel', { id: c }))).cancelled).toBe(true);
    expect((await tasks(h)).at(-1)).toMatchObject({ id, state: 'cancelled' });
    expect(await wait(h)).toMatchObject({ type: 'cancel', compileId: c, instructions: cancelInstructions(c, { task: id }) });
    expect(await wait(h)).toMatchObject({ type: 'compile', compileId: next });
    expect((await wait(h)).type).toBe('timeout');
    await refused(update(h, id, { text: 'x' }), 409, `task ${id} was cancelled`, CANCELLED);
  });

  it('done against cancel, both orders at once: the first wins, exactly one event', async () => {
    for (const order of ['done', 'cancel'] as const) {
      const c = await deliver(h);
      const { id } = await start(h, { title: 'Compile main', compileId: c });
      const release = h.holdWrite();
      const calls = { done: () => done(h, c, { status: 'failed', summary: 'x' }), cancel: () => h.ui('POST', '/api/compile/cancel', { id: c }) };
      const first = calls[order]();
      await until(() => h.compiles.get(c)!.state !== 'running', 'the first one');
      const second = calls[order === 'done' ? 'cancel' : 'done']();
      expect((await second).status).toBe(200);
      expect((await tasks(h)).at(-1)!.state).toBe('running'); // open until the first one's event is queued
      release();
      await ok(first);
      expect((await tasks(h)).at(-1)).toMatchObject({ id, state: order === 'done' ? 'failed' : 'cancelled' });
      expect(await wait(h)).toMatchObject(order === 'done' ? { type: 'task', taskId: id, state: 'failed' } : { type: 'cancel', compileId: c });
      expect((await wait(h)).type).toBe('timeout');
    }
  });

  it('two starts at once: one task; the other names it', async () => {
    const c = await deliver(h);
    const before = (await tasks(h)).length;
    const replies = await Promise.all([0, 1].map(() => h.agent('POST', '/api/agent/tasks', { title: 'x', compileId: c })));
    expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = replies.find((r) => r.status === 200)!.body.task as AgentTask;
    expect(replies.find((r) => r.status === 409)!.body.error).toBe(`task ${winner.id} already builds compile ${c}`);
    expect((await tasks(h)).length).toBeLessThanOrEqual(before + 1);
    expect(h.bridge.openTaskOf(c)?.id).toBe(winner.id);
  });

  it('a cancel during the start: the task’s 409, the cancel event, no open task', async () => {
    const c = await deliver(h);
    const release = h.holdWrite();
    const starting = h.agent('POST', '/api/agent/tasks', { title: 'x', compileId: c });
    await until(() => h.compiles.get(c)!.state === 'running', 'the start');
    const { id } = h.bridge.openTaskOf(c)!;
    const cancelling = h.ui('POST', '/api/compile/cancel', { id: c });
    await until(() => h.compiles.get(c)!.state === 'cancelled', 'the cancel');
    release();
    await refused(starting, 409, `task ${id} was cancelled`, 'Start no agent for it. Wait for the next event: it is the cancel.');
    await ok(cancelling);
    expect(h.bridge.openTaskOf(c)).toBeUndefined();
    expect(await wait(h)).toMatchObject({ type: 'cancel', compileId: c });
    expect((await wait(h)).type).toBe('timeout');
  });

  it('a cancel during an update, and an update during the cancel’s write: the task’s 409, never the compile’s', async () => {
    const c = await deliver(h);
    const { id } = await start(h, { title: 'x', compileId: c });
    const releaseUpdate = h.holdWrite();
    const updating = update(h, id, { text: 'Planning' });
    await until(() => h.compiles.get(c)!.progress?.text === 'Planning', 'the progress');
    const releaseCancel = h.holdWrite();
    const cancelling = h.ui('POST', '/api/compile/cancel', { id: c });
    await until(() => h.compiles.get(c)!.state === 'cancelled', 'the cancel');
    releaseUpdate();
    await refused(updating, 409, `task ${id} was cancelled`, CANCELLED);
    for (const body of [{ text: 'x' }, { text: 'x?', state: 'blocked' }]) await refused(update(h, id, body), 409, `task ${id} was cancelled`, CANCELLED);
    releaseCancel();
    await ok(cancelling);
    expect((await log(h)).filter((l) => l.taskId === id).map((l) => l.text)).toEqual(['Planning']); // it came before the cancel
  });

  it('a slow running update never undoes a newer question, nor sets the progress back', async () => {
    const c = await deliver(h);
    const { id } = await start(h, { title: 'x', compileId: c });
    await ok(update(h, id, { text: 's0', progress: 0.2 }));
    const release = h.holdWrite();
    const slow = update(h, id, { text: 's1', progress: 0.6 });
    await until(() => h.compiles.get(c)!.progress?.text === 's1', 'the slow one');
    await ok(update(h, id, { text: 's2' }));
    await ok(update(h, id, { text: 'Hall or plate?', state: 'blocked' }));
    release();
    await ok(slow);
    expect(h.bridge.openTaskOf(c)).toMatchObject({ state: 'blocked', text: 'Hall or plate?', progress: 0.6 });
    expect(h.compiles.get(c)!.progress).toMatchObject({ text: 's2', value: 0.6 });
    expect(await wait(h)).toMatchObject({ type: 'task', taskId: id, state: 'blocked', text: 'Hall or plate?' });
    expect((await wait(h)).type).toBe('timeout');
    await ok(done(h, c, { status: 'failed', summary: 'x' }));
    expect(await wait(h)).toMatchObject({ type: 'task', taskId: id, state: 'failed' });
  });

  it('compile done whose write fails: the user is told all the same, once', async () => {
    const c = await deliver(h);
    await start(h, { title: 'x', compileId: c });
    const release = h.holdWrite();
    const finishing = done(h, c, { status: 'failed', summary: 'boom' });
    release(new Error('disk full'));
    expect((await finishing).status).toBeGreaterThanOrEqual(500);
    await ok(done(h, c, { status: 'failed', summary: 'boom' }));
    expect(h.bridge.getState().notifications.filter((n) => n.message.includes('boom') || n.title?.includes(c))).toHaveLength(1);
    expect(await wait(h)).toMatchObject({ type: 'task', state: 'failed', text: 'boom' });
    expect((await wait(h)).type).toBe('timeout');
  });

  it('an update while compile done still writes: the task has ended', async () => {
    const c = await deliver(h);
    const { id } = await start(h, { title: 'x', compileId: c });
    const release = h.holdWrite();
    const finishing = done(h, c);
    await until(() => h.compiles.get(c)!.state === 'failed', 'the result');
    await refused(update(h, id, { text: 'x' }), 409, `task ${id} has already ended (failed)`, ENDED);
    release();
    await ok(finishing);
  });

  it('a failing write of the result or of the cancel does not hold the later compiles; one of the start leaves no task', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      for (const end of [(c: string) => done(h, c), (c: string) => h.ui('POST', '/api/compile/cancel', { id: c })]) {
        const c = await deliver(h);
        await start(h, { title: 'x', compileId: c });
        const release = h.holdWrite();
        const ending = end(c);
        release(new Error('no write'));
        expect((await ending).status).toBe(500);
        expect(h.bridge.openTaskOf(c)).toBeUndefined();
        expect(['task', 'cancel']).toContain((await wait(h)).type);
        const next = await deliver(h);
        const releaseStart = h.holdWrite();
        const starting = h.agent('POST', '/api/agent/tasks', { title: 'x', compileId: next });
        releaseStart(new Error('no write'));
        expect((await starting).status).toBe(500);
        expect(h.bridge.openTaskOf(next)).toBeUndefined();
        await ok(done(h, next));
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('a worker’s updates while the lead waits: lines with both ids, the compile’s progress, the last value kept, the status', async () => {
    const c = await deliver(h);
    const { id } = await start(h, { title: 'x', compileId: c });
    const waiting = wait(h, 20);
    await until(() => h.bridge.waiting === 1, 'the lead’s wait');
    await ok(update(h, id, { text: 'Read main; planning next', progress: 0.25 }));
    expect(h.compiles.get(c)!.progress).toEqual({ text: 'Read main; planning next', value: 0.25 });
    await ok(update(h, id, { text: 'Planned 4 nodes' }));
    expect(h.compiles.get(c)!.progress).toEqual({ text: 'Planned 4 nodes', value: 0.25 });
    expect(h.bridge.status('compile')).toMatchObject({ text: 'Planned 4 nodes', progress: 0.25 });
    // an id in the request is ignored
    await ok(update(h, id, { text: 'Writing', compileId: 'x', taskId: 'y' }));
    expect(h.bridge.waiting).toBe(1);
    await ok(update(h, id, { text: 'Pink or green?', state: 'blocked' }));
    expect(await waiting).toMatchObject({ type: 'task', taskId: id, state: 'blocked', text: 'Pink or green?', compileId: c });
    expect(h.compiles.get(c)!.progress!.text).toBe('Writing'); // a question is no progress
    expect((await log(h)).filter((l) => l.taskId !== undefined).slice(-4).map((l) => [l.text, l.level, l.source, l.compileId, l.taskId])).toEqual([
      ['Read main; planning next', 'info', 'agent', c, id],
      ['Planned 4 nodes', 'info', 'agent', c, id],
      ['Writing', 'info', 'agent', c, id],
      ['Pink or green?', 'warning', 'agent', c, id],
    ]);
  });

  it('a worker’s compile start / progress on the lead’s consumer ties nothing: the lead’s log is its own and its compile request works', async () => {
    const c = await deliver(h);
    await start(h, { title: 'x', compileId: c });
    expect(h.bridge.workingOn()).toBeNull();
    await ok(h.ui('POST', '/api/agent/message', { text: 'make it pink and compile' }));
    expect((await wait(h)).type).toBe('message');
    await ok(h.agent('POST', '/api/compile/start', { id: c }));
    await ok(h.agent('POST', '/api/compile/progress', { id: c, text: 'Planning', progress: 0.5 }));
    expect((await ok(h.agent('POST', '/api/agent/log', { text: 'mine', taskId: 'x', compileId: c }))).entry).not.toHaveProperty('compileId');
    const requested = await ok(h.agent('POST', '/api/compile/request', { reason: 'pink' }));
    await until(() => h.bridge.pendingEvents === 1, 'the requested compile event');
    expect((await wait(h)).type).toBe('timeout'); // held
    await ok(done(h, c));
    expect((await wait(h)).type).toBe('task');
    expect(await wait(h)).toMatchObject({ type: 'compile', compileId: requested.compile.id });
  });

  it('an undelivered task event goes back only while it is the newest of its task', async () => {
    const { id } = await start(h, { title: 'x' });
    await ok(update(h, id, { text: 'q?', state: 'blocked' }));
    const question = await wait(h);
    h.ops.requeueUndelivered(question);
    expect(h.bridge.peek()).toMatchObject([{ id: question.id }]);
    await wait(h);
    await ok(update(h, id, { text: 'going on' }));
    h.ops.requeueUndelivered(question);
    expect(h.bridge.peek()).toEqual([]);
  });

  it('hello names the open tasks', async () => {
    const { id } = await start(h, { title: 'Reverb' });
    expect((await ok(h.agent('POST', '/api/agent/hello', { name: 'Claude Code' }))).instructions).toContain(`Still open in the background: ${id} "Reverb" (running).`);
    await ok(update(h, id, { text: 'x', state: 'cancelled' }));
    expect((await ok(h.agent('POST', '/api/agent/hello', { name: 'Claude Code' }))).instructions).not.toContain('Still open');
  });
});

describe('through a task, after a restart, and without tasks', () => {
  it('"add a reverb and compile": the task’s event reopens the turn, the compile request counts for the message', async () => {
    const h = await setup();
    await ok(h.ui('POST', '/api/agent/message', { text: 'add a reverb and compile' }));
    expect((await wait(h)).instructions).toContain('task start "<what it does>"');
    const { id } = await start(h, { title: 'Add a reverb' });
    expect((await wait(h)).type).toBe('timeout');
    expect((await h.agent('POST', '/api/compile/request', {})).status).toBe(409); // the turn is over
    await ok(update(h, id, { text: 'Reverb added', state: 'done' }));
    expect((await wait(h)).type).toBe('task');
    const { compile } = await ok(h.agent('POST', '/api/compile/request', { reason: 'Reverb' }));
    expect(compile).toMatchObject({ requestedBy: 'agent', requestMessage: 'add a reverb and compile' });
  });

  it('a new server on the project: 404 for the surviving worker, whose compile done still works; an interrupted compile can be handed over again, its brief points at compile.md', async () => {
    const a = await setup();
    const c = await deliver(a);
    const { id } = await start(a, { title: 'x', compileId: c });
    const b = await setup({ root: a.root });
    expect((await update(b, id, { text: 'x' })).status).toBe(404);
    const again = await start(b, { title: 'again', compileId: c });
    expect((await ok(b.agent('GET', `/api/agent/tasks/${again.id}`))).instructions).toContain(`Build compile ${c} of graph "main": follow process/compile.md, its paragraph "In the background" included.`);
    const third = await setup({ root: a.root });
    await build(third, c);
    expect((await ok(done(third, c, { status: 'succeeded', summary: 'built' }))).compile.state).toBe('succeeded');
    expect((await wait(third)).type).toBe('timeout'); // no task, no task event
  });

  it('a run without tasks: the events in their order, the lines on the compile, a cancel at the end of the queue', async () => {
    const h = await setup();
    const client = path.join(h.root, 'tools', 'cmd', 'halugraph-client');
    await fsp.writeFile(client, (await fsp.readFile(client, 'utf8')).replace(/^CLIENT_VERSION = '[^']+'/m, "CLIENT_VERSION = '0.2.0'"));
    const first = await f5(h);
    await until(() => h.bridge.pendingEvents === 1, 'the first event');
    await ok(h.ui('POST', '/api/agent/message', { text: 'hi' }));
    const event = await wait(h);
    expect(event).toMatchObject({ type: 'compile', compileId: first });
    expect(event.instructions).not.toContain('task start');
    expect(h.bridge.inDialect(event, 'mcp').instructions).toContain('task_start');
    await ok(h.agent('POST', '/api/compile/start', { id: first }));
    expect((await ok(h.agent('POST', '/api/agent/log', { text: 'Read main' }))).entry.compileId).toBe(first);
    expect(h.bridge.workingOn()).toBe(first);
    const second = await f5(h);
    await until(() => h.bridge.pendingEvents === 2, 'the second event');
    await ok(h.ui('POST', '/api/compile/cancel', { id: first }));
    const message = await wait(h);
    expect(message.type).toBe('message');
    expect(message.instructions).not.toContain('task start');
    expect(await wait(h)).toMatchObject({ type: 'compile', compileId: second }); // not held
    expect(await wait(h)).toMatchObject({ type: 'cancel', compileId: first, instructions: cancelInstructions(first) });
    await ok(done(h, second));
    expect((await wait(h)).type).toBe('timeout');
    expect(await tasks(h)).toEqual([]);
  });
});
