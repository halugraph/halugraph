/**
 * python agent client ↔ REAL halugraph server (spec §6, §9): a server started in-process on a fresh temp
 * project, driven by the project's own `tools/cmd/halugraph-client` (python3 over the unix socket; on
 * Windows `python` over TCP, spec §10) for EVERY client command, asserting the printed JSON and the
 * server-side effects. UI actions go over TCP. Runs on Linux and on real Windows.
 *
 * Includes a scripted fake agent: the UI requests a compile → `wait` returns the compile event →
 * `compile start` / `progress` → the test writes the build → `compile done` → /preview/latest/ serves it.
 * *(agent compiles)* `compile request` inside and outside the artist's typed message (spec §5.6): the server's
 * refusals reach the agent as exit 2 with `error`, `hint` and `status`; a later `wait` returns the compile.
 * *(discussion first)* background tasks (spec §6.6): one client plays the waiting lead, another the worker.
 * Parallel-safe: temp project, temp HALUGRAPH_HOME, ephemeral port, deterministic git environment.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startServer, type RunningServer } from '../src/server/server';
import { forceKill, pythonCommand, removeTree } from '../src/server/testSpawn';

const WIN = process.platform === 'win32';
const PYTHON = pythonCommand();
const hasPython = spawnSync(PYTHON, ['--version']).status === 0;

interface ClientResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Parsed stdout on success, parsed stderr on failure (null when not JSON). */
  json: any;
}

const tmpDirs: string[] = [];
const savedHome = process.env.HALUGRAPH_HOME;
let base: string;
let root: string;
let server: RunningServer;
let gitEnv: NodeJS.ProcessEnv;

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Run the project's client (cwd = project root, like the agent). */
function client(args: string[], opts: { cwd?: string; stdin?: string; timeoutMs?: number; clientRoot?: string } = {}): Promise<ClientResult> {
  const r = opts.clientRoot ?? root;
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
    delete env.HALUGRAPH_ROOT;
    const proc = spawn(PYTHON, [path.join(r, 'tools', 'cmd', 'halugraph-client'), ...args], { cwd: opts.cwd ?? r, env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    proc.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    proc.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    if (opts.stdin !== undefined) proc.stdin.end(opts.stdin);
    else proc.stdin.end();
    const timer = setTimeout(() => {
      forceKill(proc);
      reject(new Error(`client ${args.join(' ')} timed out; stderr: ${stderr}`));
    }, opts.timeoutMs ?? 25_000);
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, json: parse(code === 0 ? stdout : stderr) });
    });
  });
}

async function ok(args: string[], opts: Parameters<typeof client>[1] = {}): Promise<any> {
  const res = await client(args, opts);
  expect(res.code, `${args.join(' ')} → ${res.stderr}`).toBe(0);
  return res.json;
}

/** UI-side request over TCP. */
async function ui(method: string, urlPath: string, body?: unknown): Promise<any> {
  const res = await fetch(server.url + urlPath.replace(/^\//, ''), {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  expect(res.status, `${method} ${urlPath} → ${text}`).toBeLessThan(300);
  return parse(text) ?? text;
}

async function waitFor<T>(fn: () => T | undefined | Promise<T | undefined>, ms = 10_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined && v !== null && (v as unknown) !== false) return v;
    if (Date.now() > until) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe.skipIf(!hasPython)('halugraph-client ↔ real server (every command)', () => {
  beforeAll(async () => {
    base = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-client-int-')));
    tmpDirs.push(base);
    process.env.HALUGRAPH_HOME = path.join(base, 'home');
    const cfg = path.join(base, 'gitconfig');
    await fsp.writeFile(cfg, '');
    gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: base, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
    root = path.join(base, 'my synth ✨');
    server = await startServer({ root, port: 0, uiDir: null, git: { env: gitEnv }, name: 'Client Test ✨' });
  }, 30_000);

  afterAll(async () => {
    await server?.close();
    if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
    else process.env.HALUGRAPH_HOME = savedHome;
    await Promise.all(tmpDirs.map((d) => removeTree(d)));
  });

  // ---- connection & project ---------------------------------------------------

  it('ping over the agent socket (Windows: TCP), info / project', async () => {
    const ping = await ok(['ping']);
    expect(ping).toMatchObject({ ok: true, url: server.url, root, via: WIN ? 'tcp' : 'unix' });
    const info = await ok(['info']);
    expect(info).toMatchObject({ root, url: server.url, socket: server.socket });
    expect(info.hlg.name).toBe('Client Test ✨');
    expect((await ok(['project'])).root).toBe(root);
  });

  it('works from a subfolder of the project too', async () => {
    const sub = path.join(root, 'agents', 'notes');
    expect((await ok(['ping'], { cwd: sub })).root).toBe(root);
  });

  it('hello → project + instructions; the UI sees the agent connected with its name', async () => {
    const out = await ok(['hello', '--name', 'Claude ✨']);
    expect(out.project.root).toBe(root);
    expect(out.instructions).toContain('tools/cmd/halugraph-client wait');
    expect(typeof out.pendingEvents).toBe('number');
    const state = await ui('GET', '/api/state');
    expect(state.agent).toMatchObject({ connected: true, name: 'Claude ✨' });
  });

  // ---- reading --------------------------------------------------------------------

  it('graphs, nodes, graph, graph --resolved, node, validate, events', async () => {
    expect((await ok(['graphs'])).graphs.map((g: any) => g.name)).toEqual(expect.arrayContaining(['main', 'examples/synth', 'examples/lib/voice']));
    expect((await ok(['nodes'])).nodes.map((n: any) => n.name)).toEqual(expect.arrayContaining(['output', 'audio/dac', 'ui/slider']));
    const graph = await ok(['graph', 'examples/synth']);
    expect(graph).toMatchObject({ name: 'examples/synth', file: 'graphs/examples/synth.yml' });
    expect(graph.text).toContain('nodes:');
    const resolved = await ok(['graph', 'examples/poly-synth', '--resolved']);
    expect(resolved.name).toBe('examples/poly-synth');
    expect(resolved.dependencies).toContain('examples/lib/voice');
    expect(resolved.subgraphs['examples/lib/voice']).toBeTruthy();
    expect(resolved.nodes.every((n: any) => 'definition' in n)).toBe(true);
    const node = await ok(['node', 'audio/dac']);
    expect(node.nodeType.function).toBeTruthy();
    const validate = await ok(['validate', '--graph', 'main']);
    expect(validate.diagnostics.filter((d: any) => d.severity === 'error')).toEqual([]);
    expect(Array.isArray((await ok(['validate'])).diagnostics)).toBe(true);
    expect(Array.isArray((await ok(['events'])).events)).toBe(true);
  });

  it('request errors exit 2 with the server error and hint', async () => {
    const missing = await client(['graph', 'does/not/exist']);
    expect(missing.code).toBe(2);
    expect(missing.json).toMatchObject({ status: 404 });
    expect(missing.json.hint).toContain('main');
    const invalid = await client(['node', '../escape']);
    expect(invalid.code).toBe(2);
    expect(invalid.json.status).toBe(400);
  });

  // ---- talking to the user -------------------------------------------------------

  it('notify → toast in the UI state', async () => {
    const out = await ok(['notify', 'Build', 'ready', '🎉', '--level', 'success', '--title', 'Compile']);
    expect(out.notification).toMatchObject({ message: 'Build ready 🎉', level: 'success', title: 'Compile', source: 'agent' });
    const state = await ui('GET', '/api/state');
    expect(state.notifications.at(-1)).toMatchObject({ message: 'Build ready 🎉' });
  });

  it('status set / update / --clear', async () => {
    expect((await ok(['status', 'build', 'Bundling…', '--progress', '0.5'])).status).toMatchObject({ key: 'build', text: 'Bundling…', state: 'busy', progress: 0.5 });
    expect((await ok(['status', 'build', 'Done', '--state', 'done'])).status).toMatchObject({ state: 'done' });
    let state = await ui('GET', '/api/state');
    expect(state.statuses.filter((s: any) => s.key === 'build')).toHaveLength(1);
    expect((await ok(['status', 'build', '--clear'])).removed).toBe(true);
    state = await ui('GET', '/api/state');
    expect(state.statuses.some((s: any) => s.key === 'build')).toBe(false);
    expect((await ok(['status', 'never-set', '--clear'])).removed).toBe(false);
  });

  it('log → agent log', async () => {
    const out = await ok(['log', 'reading', 'the graph', '--level', 'debug']);
    expect(out.entry).toMatchObject({ text: 'reading the graph', level: 'debug', source: 'agent' });
    expect((await ui('GET', '/api/state')).log.some((l: any) => l.text === 'reading the graph')).toBe(true);
  });

  it('error / errors list / errors clear [--compile]; port names resolve to indexes', async () => {
    const out = await ok(['error', 'Title is empty', '--severity', 'warning', '--graph', 'main', '--node', 'app', '--port', 'title', '--code', 'empty-title', '--compile', 'c-one']);
    expect(out.diagnostics[0]).toMatchObject({ message: 'Title is empty', severity: 'warning', code: 'empty-title', graph: 'main', node: 'app', port: { side: 'input', index: 1, name: 'title' }, source: 'agent', compileId: 'c-one' });
    await ok(['error', 'Bad type file', '--node-type', 'audio/dac', '--file', 'nodes/audio/dac.yaml', '--line', '3', '--compile', 'c-two']);
    await ok(['error', 'Third port', '--graph', 'main', '--node', 'app', '--port', '#2', '--side', 'input']);
    let list = await ok(['errors', 'list']);
    expect(list.diagnostics).toHaveLength(3);
    expect(list.diagnostics[1]).toMatchObject({ nodeType: 'audio/dac', file: 'nodes/audio/dac.yaml', line: 3 });
    expect(list.diagnostics[2].port).toEqual({ side: 'input', index: 2 });
    expect((await ui('GET', '/api/state')).diagnostics).toHaveLength(3);
    await ok(['errors', 'clear', '--compile', 'c-one']);
    list = await ok(['errors', 'list']);
    expect(list.diagnostics.map((d: any) => d.message)).toEqual(['Bad type file', 'Third port']);
    await ok(['errors', 'clear']);
    expect((await ok(['errors', 'list'])).diagnostics).toEqual([]);
  });

  // ---- dialogs ----------------------------------------------------------------------

  it('ask blocks until the user answers in the UI (text input by default)', async () => {
    const pending = client(['ask', 'Name', 'your synth', '--title', 'Naming', '--timeout', '20']);
    const dialog = await waitFor(async () => (await ui('GET', '/api/state')).dialogs.find((d: any) => d.markdown === 'Name your synth'));
    expect(dialog).toMatchObject({ title: 'Naming', actions: ['Submit'], input: {} });
    await ui('POST', `/api/dialogs/${encodeURIComponent(dialog.id)}/answer`, { action: 'Submit', text: 'Wobble ✨' });
    const res = await pending;
    expect(res.code, res.stderr).toBe(0);
    expect(res.json).toMatchObject({ status: 'answered', action: 'Submit', text: 'Wobble ✨', dialogId: dialog.id });
  });

  it('ask with choices; when it times out the answer later arrives via wait as an answer event', async () => {
    const asked = await ok(['ask', 'Pick a colour', '--choice', 'Red', '--choice', 'Blue', '--timeout', '1']);
    expect(asked.status).toBe('pending');
    const dialog = (await ui('GET', '/api/state')).dialogs.find((d: any) => d.id === asked.dialogId);
    expect(dialog.actions).toEqual(['Red', 'Blue']);
    expect(dialog.input).toBeNull();
    await ui('POST', `/api/dialogs/${encodeURIComponent(asked.dialogId)}/answer`, { action: 'Blue' });
    const event = await ok(['wait', '--timeout', '5']);
    expect(event).toMatchObject({ type: 'answer', dialogId: asked.dialogId, action: 'Blue', title: 'Question from the agent' });
    expect(event.instructions).toContain('Blue');
  });

  it('dialog (--markdown, --file, --file -, --no-wait, --action, --input), dialog-wait, dialog-cancel', async () => {
    const noWait = await ok(['dialog', '--title', 'Plan', '--markdown', '# Plan\n- one', '--no-wait']);
    expect(noWait.dialog).toMatchObject({ title: 'Plan', markdown: '# Plan\n- one', actions: ['OK'], state: 'open' });
    expect((await ok(['dialog-wait', noWait.dialog.id, '--timeout', '0'])).dialog.state).toBe('open');
    expect((await ok(['dialog-cancel', noWait.dialog.id])).dialog.state).toBe('cancelled');
    expect((await ok(['dialog-wait', noWait.dialog.id, '--timeout', '0'])).dialog.state).toBe('cancelled');

    const file = path.join(base, 'details ✨.md');
    await fsp.writeFile(file, '**from a file** ✨');
    const fromFile = await ok(['dialog', '--title', 'File', '--file', file, '--action', 'Yes', '--action', 'No', '--input', '--no-wait']);
    expect(fromFile.dialog).toMatchObject({ markdown: '**from a file** ✨', actions: ['Yes', 'No'], input: {} });
    const fromStdin = await ok(['dialog', '--title', 'Stdin', '--file', '-', '--no-wait'], { stdin: 'piped markdown' });
    expect(fromStdin.dialog.markdown).toBe('piped markdown');

    // blocking dialog + blocking dialog-wait, both released by the answer
    const blocking = client(['dialog', '--title', 'Confirm', '--markdown', 'Go?', '--action', 'Go', '--timeout', '20']);
    const confirm = await waitFor(async () => (await ui('GET', '/api/state')).dialogs.find((d: any) => d.title === 'Confirm'));
    const waiting = client(['dialog-wait', confirm.id, '--timeout', '20']);
    await new Promise((r) => setTimeout(r, 300));
    await ui('POST', `/api/dialogs/${encodeURIComponent(confirm.id)}/answer`, { action: 'Go' });
    const [a, b] = await Promise.all([blocking, waiting]);
    expect(a.json.dialog).toMatchObject({ state: 'answered', answer: { action: 'Go' } });
    expect(b.json.dialog.state).toBe('answered');
    // nothing was queued: both blocked calls received the answer
    expect((await ok(['events'])).events.filter((e: any) => e.type === 'answer' && e.dialogId === confirm.id)).toEqual([]);
    for (const d of [fromFile, fromStdin]) await ok(['dialog-cancel', d.dialog.id]);
  });

  it('(Agent says) kinds through the real server: dialog with one button → "say"; ask → "ask"; --say on both → "say"; the read message comes back as an answer event of kind "say"', async () => {
    const statement = await ok(['dialog', '--title', 'What I changed', '--markdown', '- the glow ✨', '--no-wait']);
    expect(statement.dialog).toMatchObject({ kind: 'say', actions: ['OK'] });
    const plan = await ok(['dialog', '--title', 'Plan', '--markdown', 'x', '--action', 'Stop', '--action', 'Build it', '--no-wait']);
    expect(plan.dialog.kind).toBe('ask');
    const report = await ok(['dialog', '--title', 'Built', '--markdown', 'x', '--action', 'Open preview', '--action', 'OK', '--say', '--no-wait']);
    expect(report.dialog.kind).toBe('say');
    const asked = await ok(['ask', 'FYI?', '--no-input', '--timeout', '0']);
    const said = await ok(['ask', 'Allow the webcam, then press OK.', '--say', '--timeout', '0']);
    const state = (await ui('GET', '/api/state')).dialogs;
    expect(state.find((d: any) => d.id === asked.dialogId)).toMatchObject({ kind: 'ask', actions: ['OK'], input: null });
    expect(state.find((d: any) => d.id === said.dialogId)).toMatchObject({ kind: 'say', actions: ['OK'], input: null, title: 'Message from the agent' });
    await ui('POST', `/api/dialogs/${encodeURIComponent(statement.dialog.id)}/answer`, { action: 'OK' });
    const event = await ok(['wait', '--timeout', '5']); // takes it: later tests expect an empty queue
    expect(event).toMatchObject({ type: 'answer', dialogId: statement.dialog.id, kind: 'say', action: 'OK', instructions: expect.stringContaining('read your message "What I changed"') });
    for (const id of [plan.dialog.id, report.dialog.id, asked.dialogId, said.dialogId]) await ok(['dialog-cancel', id]);
  });

  it('dialog errors: unknown id → exit 2 (404)', async () => {
    const res = await client(['dialog-wait', 'no-such-dialog', '--timeout', '0']);
    expect(res.code).toBe(2);
    expect(res.json.status).toBe(404);
  });

  // ---- events -------------------------------------------------------------------------

  it('wait returns a timeout event when nothing happens', async () => {
    const event = await ok(['wait', '--timeout', '1']);
    expect(event.type).toBe('timeout');
    expect(event.instructions).toContain('wait');
  });

  it('a UI message arrives at a blocked wait', async () => {
    const pending = client(['wait', '--timeout', '20']);
    await waitFor(async () => (await ui('GET', '/api/state')).agent.waiting || undefined);
    await ui('POST', '/api/agent/message', { text: 'make it pink ✨', context: { graph: 'main', nodes: ['app'] } });
    const res = await pending;
    expect(res.code, res.stderr).toBe(0);
    expect(res.json).toMatchObject({ type: 'message', text: 'make it pink ✨', context: { graph: 'main', nodes: ['app'] } });
    expect(res.json.instructions).toContain('graphs/main.yml');
  });

  it('a wait killed mid-flight does not lose the event', async () => {
    const env: NodeJS.ProcessEnv = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
    const proc = spawn(PYTHON, [path.join(root, 'tools', 'cmd', 'halugraph-client'), 'wait', '--timeout', '30'], { cwd: root, env, windowsHide: true });
    await waitFor(async () => (await ui('GET', '/api/state')).agent.waiting || undefined);
    proc.kill('SIGKILL');
    await waitFor(async () => !(await ui('GET', '/api/state')).agent.waiting || undefined);
    await ui('POST', '/api/agent/message', { text: 'still here?' });
    expect((await ok(['events'])).events.map((e: any) => e.text)).toContain('still here?');
    expect(await ok(['wait', '--timeout', '5'])).toMatchObject({ type: 'message', text: 'still here?' });
  });

  // ---- the scripted fake agent ---------------------------------------------------------

  it('compile loop: UI compile → wait → start → progress → build → done → preview', async () => {
    const requested = await ui('POST', '/api/compile', { graph: 'examples/hello-button' });
    const id = requested.compile.id as string;
    const event = await ok(['wait', '--timeout', '5']);
    expect(event).toMatchObject({ type: 'compile', compileId: id, graph: 'examples/hello-button', previewUrl: `/preview/${id}/` });
    expect(event.paths.build).toBe(`agents/compiles/build/${id}`);
    expect(event.instructions).toContain(`compile start ${id}`);
    expect(fs.existsSync(path.join(root, event.paths.input, 'graphs', 'examples', 'hello-button.yml'))).toBe(true);

    const snapshot = await ok(['graph', event.graph, '--compile', id]);
    expect(snapshot.name).toBe('examples/hello-button');
    expect((await ok(['compile', 'start', id])).compile.state).toBe('running');
    expect((await ui('GET', '/api/state')).statuses.find((s: any) => s.key === 'compile')).toMatchObject({ text: 'Compiling examples/hello-button…' });
    const progress = await ok(['compile', 'progress', id, 'Generating', 'modules', '--progress', '0.5']);
    expect(progress.compile.progress).toEqual({ text: 'Generating modules', value: 0.5 });

    const early = await client(['compile', 'done', id]);
    expect(early.code).toBe(2);
    expect(early.json.status).toBe(400);
    expect(early.json.hint).toContain(event.paths.build);

    const build = path.join(root, event.paths.build);
    await fsp.mkdir(path.join(build, 'assets'), { recursive: true });
    await fsp.writeFile(path.join(build, 'index.html'), '<!doctype html><title>hello button ✨</title><script src="./assets/app.js"></script>');
    await fsp.writeFile(path.join(build, 'assets', 'app.js'), 'document.title += "!"');
    const done = await ok(['compile', 'done', id, '--summary', 'Built hello-button: 3 nodes']);
    expect(done.compile).toMatchObject({ id, state: 'succeeded', previewUrl: `/preview/${id}/`, summary: 'Built hello-button: 3 nodes' });

    // previews have their own origin: resolve the record's path against previewBaseUrl
    const project = await ok(['info']);
    expect(new URL(project.previewBaseUrl).origin).not.toBe(new URL(project.url).origin);
    const own = new URL(done.compile.previewUrl, project.previewBaseUrl).href;
    expect((await fetch(own)).status).toBe(200);
    const latest = await fetch(`${project.previewBaseUrl}latest/`);
    expect(latest.status).toBe(200);
    expect(await latest.text()).toContain('hello button ✨');
    expect(await (await fetch(`${project.previewBaseUrl}latest/assets/app.js`)).text()).toContain('document.title');
    // old links on the UI origin redirect there
    const old = await fetch(`${server.url}preview/latest/`);
    expect(old.url).toBe(`${project.previewBaseUrl}latest/`);
    expect(await old.text()).toContain('hello button ✨');
    const list = await ok(['compile', 'list']);
    expect(list.compiles[0]).toMatchObject({ id, state: 'succeeded' });
    const state = await ui('GET', '/api/state');
    expect(state.statuses.some((s: any) => s.key === 'compile')).toBe(false);
    expect(state.notifications.some((n: any) => n.level === 'success' && n.message.includes(`Build ${id} ready`))).toBe(true);
  });

  it('compile loop: failure and cancellation', async () => {
    const failing = (await ui('POST', '/api/compile', {})).compile.id as string;
    expect((await ok(['wait', '--timeout', '5'])).compileId).toBe(failing);
    await ok(['compile', 'start', failing]);
    expect((await ok(['compile', 'done', failing, '--failed', '--summary', 'no network'])).compile.state).toBe('failed');
    expect((await ui('GET', '/api/state')).notifications.some((n: any) => n.level === 'error' && n.message.includes('no network'))).toBe(true);

    const cancelled = (await ui('POST', '/api/compile', {})).compile.id as string;
    expect((await ok(['wait', '--timeout', '5'])).compileId).toBe(cancelled);
    await ok(['compile', 'start', cancelled]);
    await ui('POST', '/api/compile/cancel', { id: cancelled });
    expect((await ok(['events'])).events.map((e: any) => e.type)).toEqual(['cancel']);
    const cancel = await ok(['wait', '--timeout', '5']);
    expect(cancel).toMatchObject({ type: 'cancel', compileId: cancelled });
    const refused = await client(['compile', 'progress', cancelled, 'still going']);
    expect(refused.code).toBe(2);
    expect(refused.json.status).toBe(409);
  });

  it('a compile cancelled before the agent saw it: wait returns only the cancel; start → exit 2 (409 "was cancelled")', async () => {
    const id = (await ui('POST', '/api/compile', { graph: '' })).compile.id as string; // "" → the main graph
    expect((await ui('GET', '/api/compiles')).compiles[0]).toMatchObject({ id, graph: 'main' });
    expect((await ui('POST', '/api/compile/cancel', { id })).cancelled).toBe(true);
    expect((await ok(['events'])).events.map((e: any) => e.type)).toEqual(['cancel']);
    expect(await ok(['wait', '--timeout', '5'])).toMatchObject({ type: 'cancel', compileId: id });
    expect((await ok(['wait', '--timeout', '0'])).type).toBe('timeout');
    const start = await client(['compile', 'start', id]);
    expect(start.code).toBe(2);
    expect(start.json.status).toBe(409);
    expect(start.json.error).toBe(`compile ${id} was cancelled`);
    expect(start.json.hint).toMatch(/wait/);
  });

  // ---- (agent compiles) compile request, spec §5.6 / §6.1 ---------------------------------

  const NO_TURN = "you can request a compile only while you handle the artist's message that asks for one";

  /** Cancel a compile as the artist would and take its `cancel` event, so the next test starts with an empty queue. */
  async function cancelAndDrain(id: string): Promise<void> {
    await ui('POST', '/api/compile/cancel', { id });
    expect(await ok(['wait', '--timeout', '5'])).toMatchObject({ type: 'cancel', compileId: id });
    expect((await ok(['wait', '--timeout', '0'])).type).toBe('timeout');
  }

  it('(agent compiles) compile request outside a typed message → exit 2 with the server’s 409 sentence; nothing is queued', async () => {
    expect((await ok(['wait', '--timeout', '0'])).type).toBe('timeout'); // a wait ends any turn
    const before = (await ui('GET', '/api/compiles')).compiles.length;
    const refused = await client(['compile', 'request', '--reason', 'unasked']);
    expect(refused.code, refused.stderr).toBe(2);
    expect(refused.stdout).toBe('');
    expect(refused.json).toEqual({ error: NO_TURN, hint: 'Tell the artist to press Compile (F5).', status: 409 });
    expect((await ui('GET', '/api/compiles')).compiles.length).toBe(before);
  });

  it('(agent compiles) a typed message → wait → compile request → Ready → wait returns that compile; a compile cannot request one', async () => {
    await ui('POST', '/api/agent/message', { text: 'make the title pink and compile ✨\nthanks!' });
    const message = await ok(['wait', '--timeout', '5']);
    expect(message).toMatchObject({ type: 'message', text: 'make the title pink and compile ✨\nthanks!' });
    expect(message.origin).toBeUndefined();
    expect(message.instructions).toContain('compile request');

    await ok(['validate', '--graph', 'main']); // what step 4 of the message's instructions asks for first
    const requested = await ok(['compile', 'request', '--reason', 'Made the title pink ✨']);
    const id = requested.compile.id as string;
    expect(requested.compile).toMatchObject({ graph: 'main', state: 'queued', requestedBy: 'agent', requestReason: 'Made the title pink ✨', requestMessage: 'make the title pink and compile ✨' });
    expect(requested.replaced).toBeUndefined();
    expect(requested.instructions).toContain(`Compile ${id} of "main" is queued.`);
    expect(requested.instructions).toContain('tools/cmd/halugraph-client wait');
    expect((await ui('GET', '/api/compiles')).compiles.find((c: any) => c.id === id)).toMatchObject({ requestedBy: 'agent', requestReason: 'Made the title pink ✨' });

    await ok(['notify', `Made the title pink — compile ${id} builds it`, '--level', 'success']);
    await ok(['status', 'agent', 'Ready', '--state', 'idle']);
    const event = await ok(['wait', '--timeout', '10']);
    expect(event).toMatchObject({ type: 'compile', compileId: id, graph: 'main' });
    expect(event.instructions).toContain(`compile start ${id}`);

    const loop = await client(['compile', 'request', '--reason', 'again']);
    expect(loop.code, loop.stderr).toBe(2);
    expect(loop.json).toEqual({ error: `you are working on compile ${id}; a compile cannot start another compile`, hint: 'Finish this compile. If the artist wants another one, tell them to press Compile (F5).', status: 409 });
    await cancelAndDrain(id);
  });

  it('(agent compiles) in one turn: a bad graph is refused (400, not counted), later requests replace earlier ones, the fifth is refused (429)', async () => {
    await ui('POST', '/api/agent/message', { text: 'build it' });
    expect((await ok(['wait', '--timeout', '5'])).type).toBe('message');

    const unknown = await client(['compile', 'request', '--graph', 'no such graph']);
    expect(unknown.code, unknown.stderr).toBe(2);
    expect(unknown.json.status).toBe(400);
    expect(unknown.json.hint).toContain('main');
    const noApp = await client(['compile', 'request', '--graph', 'examples/lib/voice']);
    expect(noApp.code, noApp.stderr).toBe(2);
    expect(noApp.json.status).toBe(400);
    expect(noApp.json.error).toBe('graph "examples/lib/voice" has no App node, so it cannot be compiled');
    expect(noApp.json.hint).toMatch(/^Graphs with an App node: .*\bmain\b.*\. Leave out the graph to compile the main graph\.$/);
    expect(noApp.json.hint).not.toContain('examples/lib/voice');

    const ids: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const a = await ok(['compile', 'request', '--reason', `try ${i}`]);
      if (ids.length) expect(a.replaced, `request ${i}`).toEqual([ids[ids.length - 1]]);
      else expect(a.replaced).toBeUndefined();
      ids.push(a.compile.id as string);
    }
    expect(new Set(ids).size).toBe(4);
    const fifth = await client(['compile', 'request', '--reason', 'try 5']);
    expect(fifth.code, fifth.stderr).toBe(2);
    expect(fifth.json).toEqual({ error: 'you already requested 4 compiles for this message', hint: `Compile ${ids[3]} is queued: reply to the artist, set your status Ready and wait for it.`, status: 429 });

    const records = (await ui('GET', '/api/compiles')).compiles;
    for (let i = 0; i < 3; i++) expect(records.find((c: any) => c.id === ids[i])).toMatchObject({ state: 'cancelled', summary: `replaced by compile ${ids[i + 1]}` });
    // the replaced compiles leave no event behind (the agent never saw them): the next event is the last request's
    const event = await ok(['wait', '--timeout', '10']);
    expect(event).toMatchObject({ type: 'compile', compileId: ids[3] });
    await cancelAndDrain(ids[3]);
  });

  it('(agent compiles) a message halugraph generated (origin) is no request: exit 2 with the server’s 409 sentence', async () => {
    await ui('POST', '/api/agent/message', { text: 'Fix the problems listed below.', origin: 'problems' });
    expect(await ok(['wait', '--timeout', '5'])).toMatchObject({ type: 'message', origin: 'problems' });
    const refused = await client(['compile', 'request']);
    expect(refused.code, refused.stderr).toBe(2);
    expect(refused.json).toEqual({ error: 'this message was generated by halugraph (Problems › Ask agent to fix), not typed by the artist', hint: 'When you are done, tell the artist they can press Compile (F5).', status: 409 });
    expect((await ok(['wait', '--timeout', '0'])).type).toBe('timeout');
  });

  // ---- (discussion first) background tasks, spec §6.6 -------------------------------------

  const taskOf = async (id: string) => (await ui('GET', '/api/state')).tasks.find((t: any) => t.id === id);

  it('(discussion first) a compile in the background: task start → the worker’s brief, its updates while the lead waits, a held second compile, compile done → the task event first', async () => {
    const id = (await ui('POST', '/api/compile', { graph: 'examples/hello-button' })).compile.id as string;
    const event = await ok(['wait', '--timeout', '5']);
    expect(event).toMatchObject({ type: 'compile', compileId: id });
    expect(event.instructions).toContain('tools/cmd/halugraph-client task start "Compile examples/hello-button"');

    const started = await ok(['task', 'start', 'Compile', 'hello-button', '✨', '--compile', id, '--kind', 'workflow']);
    const task = started.task.id as string;
    expect(task).toMatch(/^task-[0-9a-f]{8}$/);
    expect(started.task).toMatchObject({ kind: 'workflow', title: 'Compile hello-button ✨', state: 'running', compileId: id });
    expect(started.instructions).toContain(`tools/cmd/halugraph-client task show ${task}`);
    expect((await ui('GET', '/api/compiles')).compiles.find((c: any) => c.id === id).state).toBe('running');

    const brief = await ok(['task', 'show', task]);
    expect(brief.task.id).toBe(task);
    expect(brief.instructions).toContain(`You are the background worker of task ${task}`);
    expect(brief.instructions).toContain(event.paths.app);

    // the lead waits; the worker reports; a second F5 stays queued; the artist's message gets through
    const lead = client(['wait', '--timeout', '20']);
    await waitFor(async () => (await ui('GET', '/api/state')).agent.waiting || undefined);
    const updated = await ok(['task', 'update', task, 'Wrote 3 modules;', 'building next', '--progress', '0.5']);
    expect(updated.instructions).toBeUndefined();
    expect(updated.task).toMatchObject({ state: 'running', text: 'Wrote 3 modules; building next', progress: 0.5 });
    const state = await ui('GET', '/api/state');
    expect(state.log.find((l: any) => l.text === 'Wrote 3 modules; building next')).toMatchObject({ source: 'agent', taskId: task, compileId: id });
    expect((await ui('GET', '/api/compiles')).compiles.find((c: any) => c.id === id).progress).toEqual({ text: 'Wrote 3 modules; building next', value: 0.5 });
    const second = (await ui('POST', '/api/compile', {})).compile.id as string;
    await waitFor(async () => (await ok(['events'])).events.some((e: any) => e.compileId === second) || undefined);
    await ui('POST', '/api/agent/message', { text: 'how is it going?' });
    const heard = await lead;
    expect(heard.code, heard.stderr).toBe(0);
    expect(heard.json).toMatchObject({ type: 'message', text: 'how is it going?' });
    expect((await ok(['wait', '--timeout', '0'])).type).toBe('timeout'); // the second compile is held

    // the task ends only with its compile
    const refused = await client(['task', 'update', task, 'all done', '--state', 'done']);
    expect(refused.code, refused.stderr).toBe(2);
    expect(refused.json).toEqual({ error: `task ${task} builds compile ${id}`, hint: `Finish it with compile done for ${id} (failed when it cannot be built); the task ends with it.`, status: 409 });
    const build = path.join(root, event.paths.build);
    await fsp.mkdir(build, { recursive: true });
    await fsp.writeFile(path.join(build, 'index.html'), '<!doctype html><title>background ✨</title>');
    expect((await ok(['compile', 'done', id, '--summary', 'Built in the background'])).compile.state).toBe('succeeded');

    const ended = await ok(['wait', '--timeout', '5']);
    expect(ended).toMatchObject({ type: 'task', taskId: task, state: 'done', compileId: id, text: 'Built in the background' });
    expect(ended.instructions).toContain(`Compile ${id} is finished (task ${task}, done): Built in the background`);
    expect(await ok(['wait', '--timeout', '10'])).toMatchObject({ type: 'compile', compileId: second });
    await cancelAndDrain(second);
  });

  it('(discussion first) a task without a compile: blocked wakes the lead, the same task goes on, done; task show lists it', async () => {
    const task = (await ok(['task', 'start', 'Write the reverb node'])).task.id as string;
    expect(await taskOf(task)).toMatchObject({ kind: 'worker', state: 'running', title: 'Write the reverb node' });
    const lead = client(['wait', '--timeout', '20']);
    await waitFor(async () => (await ui('GET', '/api/state')).agent.waiting || undefined);
    await ok(['task', 'update', task, 'Mono or stereo?', '--state', 'blocked']);
    const blocked = await lead;
    expect(blocked.code, blocked.stderr).toBe(0);
    expect(blocked.json).toMatchObject({ type: 'task', taskId: task, state: 'blocked', text: 'Mono or stereo?' });
    expect(blocked.json.instructions).toContain('needs a decision: Mono or stereo?');
    expect((await ok(['task', 'update', task, 'Going on: stereo'])).task.state).toBe('running');
    await ok(['task', 'update', task, 'The reverb node is ready', '--state', 'done']);
    const done = await ok(['wait', '--timeout', '5']);
    expect(done).toMatchObject({ type: 'task', taskId: task, state: 'done', text: 'The reverb node is ready' });
    expect(done.compileId).toBeUndefined();
    const all = await ok(['task', 'show']);
    expect(all.tasks.find((t: any) => t.id === task)).toMatchObject({ state: 'done', finishedAt: expect.any(String) });
    expect((await ok(['wait', '--timeout', '0'])).type).toBe('timeout');
  });

  it('(discussion first) the user cancels a task: one event, then the worker’s next update exits 2; an unknown task → 404', async () => {
    const task = (await ok(['task', 'start', 'Research drum machines'])).task.id as string;
    expect(await ui('POST', `/api/agent/tasks/${task}/cancel`, {})).toMatchObject({ cancelled: true, task: { state: 'cancelled' } });
    expect(await ok(['wait', '--timeout', '5'])).toMatchObject({ type: 'task', taskId: task, state: 'cancelled' });
    const late = await client(['task', 'update', task, 'still going']);
    expect(late.code, late.stderr).toBe(2);
    expect(late.json).toEqual({ error: `task ${task} was cancelled`, hint: 'Stop working on it now. A background worker ends its turn; the lead goes on with its loop.', status: 409 });
    const unknown = await client(['task', 'show', 'task-00000000']);
    expect(unknown.code, unknown.stderr).toBe(2);
    expect(unknown.json).toMatchObject({ error: 'unknown task "task-00000000"', status: 404 });
    expect((await ok(['wait', '--timeout', '0'])).type).toBe('timeout');
  });

  // ---- shutdown ------------------------------------------------------------------------

  it('a blocked wait receives shutdown; afterwards the client reports "not running" (exit 3)', async () => {
    const pending = client(['wait', '--timeout', '30']);
    await waitFor(async () => (await ui('GET', '/api/state')).agent.waiting || undefined);
    await server.close();
    const res = await pending;
    expect(res.code, res.stderr).toBe(0);
    expect(res.json.type).toBe('shutdown');
    expect(res.json.instructions).toMatch(/do not call wait/i);
    const after = await client(['ping']);
    expect(after.code).toBe(3);
    expect(after.json.hint).toContain('halugraph');
    const hello = await client(['hello']);
    expect(hello.code).toBe(3);
  });
});
