/**
 * python client ↔ REAL halugraph server (spec §9 "python client ↔ real server tests").
 *
 * Starts `tsx src/server/cli.ts <tmp project> --port 0 --no-open` (which initializes the project and seeds
 * tools/cmd/halugraph-client from templates/project) and drives it with the project's own copy of the
 * client, exactly like an agent would. UI-side actions (answering dialogs, sending messages, requesting a
 * compile) are done over TCP with fetch. Only spec-defined behaviour is asserted.
 *
 * Skipped only when python (python3; Windows: python — testSpawn.ts `pythonCommand`) or tsx /
 * src/server/cli.ts is missing. Runs on Linux and on real Windows, where the client connects over TCP
 * (spec §10: no AF_UNIX client there; the server's named pipe is for Node-based consumers).
 * Parallel-safe: temp project + temp HALUGRAPH_HOME, ephemeral port. Servers start through
 * spawnNodeWatched (src/server/testSpawn.ts): they stop when this runner dies, even by SIGKILL.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { forceKill, pythonCommand, removeTree, spawnNodeWatched } from '../../src/server/testSpawn';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = join(REPO, 'src', 'server', 'cli.ts');
const TSX = join(REPO, 'node_modules', '.bin', 'tsx');
const WIN = process.platform === 'win32';
const PYTHON = pythonCommand();
const hasPython = spawnSync(PYTHON, ['--version']).status === 0;
const enabled = existsSync(CLI) && existsSync(TSX) && hasPython;

interface ClientResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Parsed stdout (exit 0) or stderr (failures); null when not JSON. */
  json: any;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Run the project's own client with python3 / Windows python (cwd = project root). */
function client(root: string, args: string[], timeoutMs = 25000): Promise<ClientResult> {
  return new Promise((resolvePromise, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
    delete env.HALUGRAPH_ROOT;
    const proc = spawn(PYTHON, [join(root, 'tools', 'cmd', 'halugraph-client'), ...args], { cwd: root, env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    proc.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    proc.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      forceKill(proc);
      reject(new Error(`client ${args.join(' ')} timed out; stderr: ${stderr}`));
    }, timeoutMs);
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr, json: parse(code === 0 ? stdout : stderr) });
    });
  });
}

async function ok(root: string, args: string[]): Promise<any> {
  const res = await client(root, args);
  expect(res.code, `${args.join(' ')} → ${res.stderr}`).toBe(0);
  return res.json;
}

function startServer(root: string, home: string): Promise<{ proc: ChildProcess; url: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, HALUGRAPH_HOME: home };
  delete env.HALUGRAPH_PORT;
  const proc = spawnNodeWatched(['--import', 'tsx', CLI, root, '--port', '0', '--no-open'], { cwd: REPO, env });
  return new Promise((resolvePromise, reject) => {
    let output = '';
    const timer = setTimeout(() => {
      forceKill(proc); // never leave a half-started server behind
      reject(new Error(`server did not start:\n${output}`));
    }, 25000);
    const onData = (d: Buffer) => {
      output += d.toString('utf8');
      const m = /listening on (http:\/\/\S+?\/?)\s/.exec(output);
      if (m) {
        clearTimeout(timer);
        resolvePromise({ proc, url: m[1].endsWith('/') ? m[1] : `${m[1]}/` });
      }
    };
    proc.stdout!.on('data', onData);
    proc.stderr!.on('data', onData);
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited early (${code}):\n${output}`));
    });
  });
}

/** Stop gracefully: SIGTERM; on Windows (no SIGTERM) POST /api/shutdown like `halugraph stop`. Forced after 5 s. */
function stopServer(server: { proc: ChildProcess; url: string }): Promise<void> {
  const { proc } = server;
  return new Promise((resolvePromise) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return resolvePromise();
    const timer = setTimeout(() => forceKill(proc), 5000);
    proc.on('exit', () => {
      clearTimeout(timer);
      resolvePromise();
    });
    if (!WIN) proc.kill('SIGTERM');
    else void fetch(`${server.url}api/shutdown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => undefined);
  });
}

describe.skipIf(!enabled)('halugraph-client ↔ real server', () => {
  let base: string;
  let root: string;
  let server: { proc: ChildProcess; url: string };

  /** UI-side request over TCP. */
  async function ui(method: string, path: string, body?: unknown): Promise<any> {
    const res = await fetch(server.url + path.replace(/^\//, ''), {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    expect(res.status, `${method} ${path} → ${text}`).toBeLessThan(300);
    return text ? JSON.parse(text) : null;
  }

  async function openDialogs(): Promise<any[]> {
    const state = await ui('GET', '/api/state');
    return state.dialogs as any[];
  }

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), 'hlgc-real-'));
    root = join(base, 'my project ✨');
    const home = join(base, 'home');
    mkdirSync(home);
    server = await startServer(root, home);
  }, 30000);

  afterAll(async () => {
    if (server) await stopServer(server);
    if (base) await removeTree(base);
  });

  it('seeds the client into the project as an executable (Windows: the exec bit lives in git\'s index)', () => {
    const script = join(root, 'tools', 'cmd', 'halugraph-client');
    expect(existsSync(script)).toBe(true);
    // Windows file systems have no exec bit (stat reports 0o666): the committed mode is what a clone or
    // Git Bash on another machine sees
    if (WIN) expect(spawnSync('git', ['ls-files', '-s', 'tools/cmd/halugraph-client'], { cwd: root, encoding: 'utf8' }).stdout).toMatch(/^100755 /);
    else expect(statSync(script).mode & 0o111).not.toBe(0);
    expect(existsSync(join(root, 'tools', 'doc', 'halugraph-client.md'))).toBe(true);
  });

  it('ping connects over the agent socket (Windows: over TCP, spec §10)', async () => {
    const out = await ok(root, ['ping']);
    expect(out.ok).toBe(true);
    expect(realpathSync(out.root)).toBe(realpathSync(root));
    expect(out.via).toBe(WIN ? 'tcp' : 'unix');
    expect(out.url).toBe(server.url);
  });

  it('hello returns project info and instructions', async () => {
    const out = await ok(root, ['hello', '--name', 'test agent']);
    expect(realpathSync(out.project.root)).toBe(realpathSync(root));
    expect(typeof out.instructions).toBe('string');
    expect(out.instructions.length).toBeGreaterThan(0);
    expect(typeof out.pendingEvents).toBe('number');
  });

  it('wait returns a timeout event when nothing happens', async () => {
    const event = await ok(root, ['wait', '--timeout', '1']);
    expect(event.type).toBe('timeout');
    expect(event.instructions).toBeTruthy();
  });

  it('delivers a UI message as a message event', async () => {
    await ui('POST', '/api/agent/message', { text: 'make it pink ✨', context: { graph: 'main' } });
    const event = await ok(root, ['wait', '--timeout', '5']);
    expect(event.type).toBe('message');
    expect(event.text).toBe('make it pink ✨');
    expect(event.instructions).toBeTruthy();
  });

  it('notify, status and log are accepted and visible in the state', async () => {
    const n = await ok(root, ['notify', 'Build ready 🎉', '--level', 'success', '--title', 'Compile']);
    expect(n.notification.message).toBe('Build ready 🎉');
    expect(n.notification.level).toBe('success');
    const s = await ok(root, ['status', 'build', 'Bundling…', '--progress', '0.5']);
    expect(s.status).toMatchObject({ key: 'build', text: 'Bundling…', state: 'busy', progress: 0.5 });
    let state = await ui('GET', '/api/state');
    expect(state.statuses.some((x: any) => x.key === 'build')).toBe(true);
    await ok(root, ['status', 'build', '--clear']);
    state = await ui('GET', '/api/state');
    expect(state.statuses.some((x: any) => x.key === 'build')).toBe(false);
    await ok(root, ['log', 'reading the graph', '--level', 'debug']);
  });

  it('reports, lists and clears problems', async () => {
    const out = await ok(root, ['error', 'Cutoff too high', '--severity', 'warning', '--graph', 'main', '--node', 'app',
      '--port', 'content', '--code', 'bad-cutoff', '--compile', 'c-test']);
    expect(out.diagnostics[0]).toMatchObject({ message: 'Cutoff too high', severity: 'warning', graph: 'main',
      node: 'app', source: 'agent', compileId: 'c-test' });
    let list = await ok(root, ['errors', 'list']);
    expect(list.diagnostics.some((d: any) => d.message === 'Cutoff too high')).toBe(true);
    await ok(root, ['errors', 'clear', '--compile', 'c-test']);
    list = await ok(root, ['errors', 'list']);
    expect(list.diagnostics.some((d: any) => d.message === 'Cutoff too high')).toBe(false);
  });

  it('ask returns pending, then dialog-wait / dialog-cancel manage the dialog', async () => {
    const asked = await ok(root, ['ask', 'Which colour?', '--timeout', '0']);
    expect(asked.status).toBe('pending');
    const id = asked.dialogId as string;
    let waited = await ok(root, ['dialog-wait', id, '--timeout', '0']);
    expect(waited.dialog.state).toBe('open');
    await ok(root, ['dialog-cancel', id]);
    waited = await ok(root, ['dialog-wait', id, '--timeout', '0']);
    expect(waited.dialog.state).toBe('cancelled');
  });

  it('a blocked ask returns the answer the user gives in the UI', async () => {
    const pending = client(root, ['ask', 'Name your synth', '--timeout', '20']);
    let dialog: any;
    for (let i = 0; i < 100 && !dialog; i++) {
      dialog = (await openDialogs()).find((d) => d.markdown === 'Name your synth');
      if (!dialog) await new Promise((r) => setTimeout(r, 50));
    }
    expect(dialog).toBeTruthy();
    expect(dialog.actions).toEqual(['Submit']);
    await ui('POST', `/api/dialogs/${encodeURIComponent(dialog.id)}/answer`, { action: 'Submit', text: 'Wobble' });
    const res = await pending;
    expect(res.code, res.stderr).toBe(0);
    expect(res.json).toMatchObject({ status: 'answered', action: 'Submit', text: 'Wobble' });
  });

  it('an answer after ask timed out arrives as an answer event', async () => {
    const asked = await ok(root, ['ask', 'Pick one', '--choice', 'Red', '--choice', 'Blue', '--timeout', '0']);
    expect(asked.status).toBe('pending');
    await ui('POST', `/api/dialogs/${encodeURIComponent(asked.dialogId)}/answer`, { action: 'Blue' });
    const event = await ok(root, ['wait', '--timeout', '5']);
    expect(event).toMatchObject({ type: 'answer', dialogId: asked.dialogId, action: 'Blue' });
  });

  it('reads graphs, node types, resolved graphs and validation', async () => {
    const graphs = await ok(root, ['graphs']);
    expect(graphs.graphs.map((g: any) => g.name)).toContain('main');
    const nodes = await ok(root, ['nodes']);
    expect(nodes.nodes.map((n: any) => n.name)).toContain('output');
    const graph = await ok(root, ['graph', 'main']);
    expect(graph.name).toBe('main');
    expect(typeof graph.text).toBe('string');
    const resolved = await ok(root, ['graph', 'main', '--resolved']);
    expect(resolved.name).toBe('main');
    expect(Array.isArray(resolved.nodes)).toBe(true);
    const node = await ok(root, ['node', 'output']);
    expect(node.nodeType).toBeTruthy();
    const validate = await ok(root, ['validate', '--graph', 'main']);
    expect(Array.isArray(validate.diagnostics)).toBe(true);
    await ok(root, ['info']);
    await ok(root, ['events']);
  });

  it('edit changes graphs; a batch that does not fit writes nothing and exits 2', async () => {
    const ops = [
      { op: 'create_graph', graph: 'client/edit' },
      { op: 'add_node', graph: 'client/edit', node: { id: 'knob', type: 'ui/knob', action: 'Lautstärke' } },
    ];
    writeFileSync(join(root, 'agents', 'tmp', 'edit.json'), JSON.stringify({ summary: 'A knob', ops }));
    const res = await ok(root, ['edit', '--file', join(root, 'agents', 'tmp', 'edit.json')]);
    expect(res).toEqual({ changes: [{ graph: 'client/edit', event: 'add', added: ['knob'], changed: [], removed: [] }], diagnostics: [] });
    expect((await ok(root, ['graph', 'client/edit'])).text).toContain('Lautstärke');
    const refused = await client(root, ['edit', '--ops', JSON.stringify([{ op: 'delete_graph', graph: 'client/edit' }, ops[1]])]);
    expect(refused.code).toBe(2);
    expect(JSON.parse(refused.stderr)).toMatchObject({ error: 'op 2 (add_node): there is no graph "client/edit"', hint: expect.any(String), status: 400 });
    await ok(root, ['edit', '--ops', '[{"op": "delete_graph", "graph": "client/edit"}]']);
  });

  it('maps HTTP errors to exit code 2 with the server error', async () => {
    const res = await client(root, ['graph', 'does/not/exist']);
    expect(res.code).toBe(2);
    expect(res.json.error).toBeTruthy();
    expect(res.json.status).toBe(404);
  });

  it('the server accepts the DELETE requests the client sends (JSON content type, empty body)', async () => {
    // status --clear / dialog-cancel / errors clear send Content-Type: application/json with no body;
    // the §5.3 guard must not answer 415 and the JSON parser must not reject the empty body
    await ok(root, ['status', 'probe', 'x']);
    await ok(root, ['status', 'probe', '--clear']);
    await ok(root, ['errors', 'clear']);
  });

  it('refuses an instance.json that belongs to another folder (a copied project)', async () => {
    const copy = join(base, 'copy of project');
    mkdirSync(join(copy, 'util'), { recursive: true });
    mkdirSync(join(copy, 'tools', 'cmd'), { recursive: true });
    writeFileSync(join(copy, '.hlg'), 'halugraph: 0.1.0\nname: copy\ndescription: ""\nmain: main\n');
    writeFileSync(join(copy, 'util', 'instance.json'), readFileSync(join(root, 'util', 'instance.json')));
    copyFileSync(join(root, 'tools', 'cmd', 'halugraph-client'), join(copy, 'tools', 'cmd', 'halugraph-client'));
    const res = await client(copy, ['ping']);
    expect(res.code, res.stdout).toBe(3);
    expect(res.json.error).toContain('another project');
  });

  it('runs a full compile lifecycle', async () => {
    const requested = await ui('POST', '/api/compile', {});
    const event = await ok(root, ['wait', '--timeout', '5']);
    expect(event.type).toBe('compile');
    expect(event.compileId).toBe(requested.compile.id);
    const id = event.compileId as string;
    const snapshot = await ok(root, ['graph', event.graph, '--resolved', '--compile', id]);
    expect(snapshot.name).toBe(event.graph);
    await ok(root, ['compile', 'start', id]);
    await ok(root, ['compile', 'progress', id, 'Generating modules', '--progress', '0.5']);
    const early = await client(root, ['compile', 'done', id]);
    expect(early.code).toBe(2); // no build/<id>/index.html yet
    expect(early.json.hint).toBeTruthy();
    const build = join(root, event.paths.build);
    mkdirSync(build, { recursive: true });
    writeFileSync(join(build, 'index.html'), '<!doctype html><title>ok</title>');
    await ok(root, ['compile', 'done', id, '--summary', 'test build']);
    const list = await ok(root, ['compile', 'list']);
    expect(list.compiles[0]).toMatchObject({ id, state: 'succeeded' });
  });

  it('(compile updates, spec §6.4) log lines during a compile carry it: after the wait that hands it over, after compile start; not after the next wait', async () => {
    const requested = await ui('POST', '/api/compile', {});
    const id = requested.compile.id as string;
    let event: any;
    for (let i = 0; i < 20 && event?.compileId !== id; i++) event = await ok(root, ['wait', '--timeout', '5']); // a seeded app is copied first
    expect(event).toMatchObject({ type: 'compile', compileId: id });
    const before = await ok(root, ['log', 'Planned 3 nodes — 1 reused; next']);
    expect(before.entry).toMatchObject({ source: 'agent', text: 'Planned 3 nodes — 1 reused; next', compileId: id });
    await ok(root, ['compile', 'start', id]);
    expect((await ok(root, ['log', 'Wrote 2 of 3 modules; the page next'])).entry.compileId).toBe(id);
    const tagged = ((await ui('GET', '/api/state')).log as { text: string; source: string; compileId?: string }[]).filter((l) => l.compileId === id);
    expect(tagged[0]).toMatchObject({ source: 'server', text: expect.stringMatching(new RegExp(`^Compile ${id} of main requested`)) });
    expect(tagged.filter((l) => l.source === 'agent').map((l) => l.text)).toEqual(['Planned 3 nodes — 1 reused; next', 'Wrote 2 of 3 modules; the page next']);
    expect((await ok(root, ['wait', '--timeout', '0'])).type).toBe('timeout');
    expect((await ok(root, ['log', 'idle again'])).entry).not.toHaveProperty('compileId');
    await ok(root, ['compile', 'done', id, '--failed', '--summary', 'test over']);
  });

  it('a waiting client receives shutdown, then the client reports "not running" (exit 3)', async () => {
    const waiting = client(root, ['wait', '--timeout', '30']);
    let sawWaiter = false;
    for (let i = 0; i < 100 && !sawWaiter; i++) {
      const state = await ui('GET', '/api/state');
      sawWaiter = Boolean(state.agent?.waiting);
      if (!sawWaiter) await new Promise((r) => setTimeout(r, 50));
    }
    expect(sawWaiter, 'the blocked wait never showed up as agent.waiting in /api/state').toBe(true);
    await stopServer(server);
    const res = await waiting;
    expect(res.code, res.stderr).toBe(0);
    expect(res.json.type).toBe('shutdown');
    const after = await client(root, ['ping']);
    expect(after.code).toBe(3);
    expect(after.json.hint).toContain('Ask the user to start it: halugraph');
  });
});

describe.skipIf(!enabled)('halugraph-client ping --wait ↔ real server (the agent waiting for halugraph to start)', () => {
  let base: string;
  let root: string;
  let home: string;
  let server: { proc: ChildProcess; url: string } | undefined;

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), 'hlgc-wait-'));
    root = join(base, 'late start ✨');
    home = join(base, 'home');
    mkdirSync(home);
    // First start initializes the project (seeds the client); then halugraph stops, as if the user quit it.
    const first = await startServer(root, home);
    await stopServer(first);
  }, 30000);

  afterAll(async () => {
    if (server) await stopServer(server);
    if (base) await removeTree(base);
  });

  it('gives up with exit 3 when halugraph is not started in time', async () => {
    const res = await client(root, ['ping', '--wait', '1']);
    expect(res.code, res.stderr).toBe(3);
    expect(res.json.error).toContain('did not answer within 1 s');
    expect(res.json.hint).toContain('Ask the user to start it: halugraph');
  });

  it('returns as soon as the user starts halugraph', async () => {
    const waiting = client(root, ['ping', '--wait', '60'], 70000);
    await new Promise((r) => setTimeout(r, 800));
    server = await startServer(root, home);
    const res = await waiting;
    expect(res.code, res.stderr).toBe(0);
    expect(res.json.ok).toBe(true);
    expect(realpathSync(res.json.root)).toBe(realpathSync(root));
    expect(res.json.url).toBe(server.url);
    expect(res.json.waited).toBeGreaterThanOrEqual(0.5);
    expect(res.json.waited).toBeLessThan(60);
  }, 80000);

  it('a user\'s ping / graphs is not an agent: presence stays disconnected until hello (spec §6.4)', async () => {
    expect(server, 'started by the previous test').toBeDefined();
    const presence = async () => (await (await fetch(`${server!.url}api/state`)).json()).agent;
    await ok(root, ['ping']);
    await ok(root, ['graphs']);
    await ok(root, ['info']);
    expect(await presence()).toEqual({ connected: false, waiting: false });
    await ok(root, ['hello', '--name', 'Claude']);
    expect(await presence()).toMatchObject({ connected: true, waiting: false, name: 'Claude' });
  });

  it('the server stops gracefully when this runner is gone (its stdin pipe ends)', async () => {
    const proc = server!.proc;
    const exited = new Promise<number | null>((r) => proc.on('exit', (c) => r(c)));
    proc.stdin!.end(); // what the OS does when a killed runner's end of the pipe closes
    expect(await exited).toBe(0);
    expect(existsSync(join(root, 'util', 'instance.json'))).toBe(false);
    server = undefined;
  }, 20000);
});
