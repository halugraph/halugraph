/**
 * The Playwright harness helpers in e2e/project.ts (used by e2e/fixtures.ts), tested with vitest: they
 * start real servers and must never leak a process or a temp folder, even when a start fails.
 *
 * This file lives here because vitest does not collect from e2e/ (Playwright's testDir, whose default
 * testMatch would pick up a *.test.ts there).
 */
import fs from 'node:fs';
import net from 'node:net';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  BROWSER_ARGS,
  TUTORIAL_STORAGE_KEY,
  assertNoLeftovers,
  dismissTutorialInvitation,
  rememberFullEditor,
  rememberPhoneLayout,
  PHONE_LAYOUT_STORAGE_KEY,
  VIEW_STORAGE_KEY,
  findLeftovers,
  launchServer,
  opencodeAuthPath,
  prepareRun,
  readLedger,
  recordProcess,
  requestStop,
  startProject,
  uiLoadProblem,
  waitForExit,
  worldEnv,
  type LedgerEntry,
} from '../../e2e/project';
import { PHONE_LAYOUT_KEY } from '../shared/phoneLayout';
import { OPENCODE_GUARD_ENV } from '../cloud/testing/opencodeGuards';
import { opencodeAuthFile, opencodeModelSetUp, readTextFile } from './terminal/agents';
import { startMcpAgent, type McpAgent } from '../../e2e/fake-agents/mcp-agent-driver';
import { forceKill, pythonCommand, removeTree } from './testSpawn';

const WIN = process.platform === 'win32';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const hasPython = spawnSync(pythonCommand(), ['--version']).status === 0;
const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
});

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(pred: () => boolean, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > until) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('launchServer', () => {
  it('rejects with the output when the process exits before listening', async () => {
    const err = await launchServer({ args: ['-e', 'console.log("boom ✨"); process.exit(4)'] }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/exited early \(4\)/);
    expect((err as Error).message).toContain('boom ✨');
  });

  it('kills a process that never starts listening and rejects after the timeout', async () => {
    let pid = 0;
    const err = await launchServer({
      args: ['-e', 'setInterval(() => {}, 1000)'],
      startTimeoutMs: 300,
      onSpawn: (child) => (pid = child.pid!),
    }).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/did not start within 300 ms/);
    expect(pid).toBeGreaterThan(0);
    await waitFor(() => !pidAlive(pid));
  });

  it('the parent watch never keeps a server alive by itself: a server that is done exits on its own (both platforms)', async () => {
    // a ref'd stdin pipe would keep it alive until the forced kill (which would give a non-zero code)
    const launched = await launchServer({
      args: ['-e', 'const t = setInterval(() => {}, 1000); setTimeout(() => clearInterval(t), 300); console.log("halugraph: listening on http://127.0.0.1:1")'],
    });
    const code = await waitForExit(launched.child, 5000);
    expect({ code, signal: launched.child.signalCode }).toEqual({ code: 0, signal: null });
  });

  // POSIX only: Windows has no SIGTERM (the harness stops Windows servers with POST /api/shutdown — see
  // the startProject test); the platform-neutral variant is the test above
  it.skipIf(WIN)('the parent watch never keeps a server alive by itself: a stopped server exits on its own', async () => {
    // exits naturally once its interval is cleared; a ref'd stdin pipe would keep it alive until SIGKILL
    const launched = await launchServer({
      // the handler is installed BEFORE "listening" is printed: the SIGTERM may follow right away
      args: ['-e', 'const t = setInterval(() => {}, 1000); process.on("SIGTERM", () => clearInterval(t)); console.log("halugraph: listening on http://127.0.0.1:1")'],
    });
    launched.child.kill('SIGTERM');
    const code = await waitForExit(launched.child, 5000);
    expect({ code, signal: launched.child.signalCode }).toEqual({ code: 0, signal: null });
  });

  it('resolves with the URL (always with a trailing slash)', async () => {
    const launched = await launchServer({ args: ['-e', 'console.log("halugraph: listening on http://127.0.0.1:1234"); setInterval(() => {}, 1000)'] });
    try {
      expect(launched.url).toBe('http://127.0.0.1:1234/');
    } finally {
      forceKill(launched.child);
    }
  });

  it('requestStop: SIGTERM on POSIX; on Windows POST /api/shutdown to the url (no signal is sent)', async () => {
    const seen: string[] = [];
    const http = await import('node:http');
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        seen.push(`${req.method} ${req.url} ${req.headers['content-type']} ${body}`);
        res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
    try {
      const killed: string[] = [];
      const fake = { exitCode: null, signalCode: null, kill: (s: string) => killed.push(s) } as never;
      requestStop(fake, url, 'linux');
      expect(killed).toEqual(['SIGTERM']);
      requestStop(fake, url, 'win32');
      await new Promise<void>((resolve) => {
        const t = setInterval(() => seen.length && (clearInterval(t), resolve()), 10);
      });
      expect(seen).toEqual(['POST /api/shutdown application/json {}']);
      expect(killed).toEqual(['SIGTERM']);
      requestStop({ exitCode: 0, signalCode: null, kill: (s: string) => killed.push(s) } as never, url, 'linux'); // already gone
      expect(killed).toEqual(['SIGTERM']);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

describe('(OpenCode) worldEnv: a test server\'s environment (spec §11.9)', () => {
  const developer: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    HOME: '/home/dev',
    USERPROFILE: 'C:\\Users\\dev',
    ANTHROPIC_API_KEY: 'sk-dev',
    openai_api_key: 'sk-dev-lower',
    OPENCODE_AUTH_CONTENT: '{"anthropic":{"type":"api","key":"x"}}',
    OPENCODE_CONFIG: '/home/dev/oc.json',
    Opencode_Config_Content: '{"model":"anthropic/x"}',
    XDG_CONFIG_HOME: 'relative/config',
    XDG_DATA_HOME: '/home/dev/.local/share',
    HALUGRAPH_PORT: '4747',
    HALUGRAPH_AGENT_PATH: '/real/agents',
    GIT_DIR: '/x/.git',
    BROWSER: 'firefox',
    KEEP_ME: 'yes ✨',
  };

  it('keeps the rest, puts HOME, HALUGRAPH_HOME, git and the four XDG folders into the world (absolute)', () => {
    const base = path.join(os.tmpdir(), 'hlg-e2e-world ✨');
    const env = worldEnv(base, developer);
    expect(env).toMatchObject({
      PATH: '/usr/bin',
      KEEP_ME: 'yes ✨',
      HOME: base,
      HALUGRAPH_HOME: path.join(base, 'home'),
      // (installers, spec §14.10) every test world turns the update check off, checkouts included
      HALUGRAPH_NO_UPDATE: '1',
      GIT_CONFIG_GLOBAL: path.join(base, 'gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
      XDG_CONFIG_HOME: path.join(base, '.config'),
      XDG_DATA_HOME: path.join(base, '.local', 'share'),
      XDG_CACHE_HOME: path.join(base, '.cache'),
      XDG_STATE_HOME: path.join(base, '.local', 'state'),
    });
    for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME']) expect(path.isAbsolute(env[k]!), k).toBe(true);
    for (const k of ['HALUGRAPH_PORT', 'HALUGRAPH_AGENT_PATH', 'GIT_DIR', 'BROWSER']) expect(env, k).not.toHaveProperty(k);
    // the developer's environment is left alone
    expect(developer.ANTHROPIC_API_KEY).toBe('sk-dev');
  });

  it('the OpenCode guards: no model sign-in and no OpenCode setting of the developer\'s (any letter case), no update, no Zen', () => {
    const env = worldEnv(path.join(os.tmpdir(), 'w'), developer);
    for (const k of Object.keys(env)) {
      expect(k.toUpperCase().endsWith('_API_KEY'), k).toBe(false);
      if (k.toUpperCase().startsWith('OPENCODE_')) expect(OPENCODE_GUARD_ENV, k).toHaveProperty(k);
    }
    expect(env).toMatchObject(OPENCODE_GUARD_ENV);
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toEqual({ disabled_providers: ['opencode'] });
  });

  it('the launcher sees no model in a fresh world; opencodeAuthPath is the auth.json it looks for (Linux and Windows: this OS)', async () => {
    const base = await tmp('hlg-e2e-world-');
    // a developer's own sign-in in their real home must not count: on Windows the model check reads USERPROFILE,
    // which the world does not replace — the absolute XDG_DATA_HOME inside the world wins over it
    const home = await tmp('hlg-e2e-developer-');
    await fsp.mkdir(path.join(home, '.local', 'share', 'opencode'), { recursive: true });
    await fsp.writeFile(path.join(home, '.local', 'share', 'opencode', 'auth.json'), '{"anthropic":{"type":"api","key":"x"}}');
    const env = worldEnv(base, { ...developer, HOME: home, USERPROFILE: home });
    expect(opencodeAuthFile(env)).toBe(opencodeAuthPath(base));
    expect(opencodeModelSetUp(env, readTextFile)).toBe(false);
    await fsp.mkdir(path.dirname(opencodeAuthPath(base)), { recursive: true });
    await fsp.writeFile(opencodeAuthPath(base), '{"github-copilot":{"type":"oauth","refresh":"x"}}');
    expect(opencodeModelSetUp(env, readTextFile)).toBe(true);
  });
});

describe('startProject', () => {
  it('a failed start leaves no temp project behind', async () => {
    const tmpRoot = await tmp('hlg-e2e-harness-');
    const err = await startProject({ uiDir: tmpRoot, tmpRoot, extraArgs: ['--port', 'not-a-port'] }).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/exited early/);
    expect(fs.readdirSync(tmpRoot)).toEqual([]);
  }, 30_000);

  it.skipIf(!hasPython)('starts a real server for a fresh project; client + api work; dispose stops it and removes everything', async () => {
    const tmpRoot = await tmp('hlg-e2e-harness-');
    const ui = path.join(tmpRoot, 'ui');
    await fsp.mkdir(ui);
    await fsp.writeFile(path.join(ui, 'index.html'), '<!doctype html><title>halugraph test ui</title>');
    const hlg = await startProject({ uiDir: ui, tmpRoot, name: 'Harness ✨' });
    let disposed = false;
    try {
      expect(hlg.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
      expect(hlg.root).toContain('e2e project ✨');
      expect((await hlg.api.get('/api/project')).hlg.name).toBe('Harness ✨');
      expect(await (await fetch(hlg.url)).text()).toContain('halugraph test ui');
      // previews live on their own origin
      expect(hlg.previewBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/preview\/$/);
      expect(new URL(hlg.previewBaseUrl).origin).not.toBe(new URL(hlg.url).origin);
      expect(hlg.previewBaseUrl).toBe((await hlg.api.get('/api/project')).previewBaseUrl);
      expect((await fetch(`${hlg.previewBaseUrl}latest/`)).status).toBe(404); // nothing built yet
      expect(hlg.output()).toContain(`halugraph: previews on ${hlg.previewBaseUrl}`);
      const ping = await hlg.client(['ping']);
      expect(ping.code, ping.stderr).toBe(0);
      expect(ping.json).toMatchObject({ ok: true, root: hlg.root });
      await expect(hlg.api.get('/api/graph?name=nope')).rejects.toThrow(/HTTP 404/);
      const previewBaseUrl = hlg.previewBaseUrl;
      await hlg.dispose();
      disposed = true;
      expect(await hlg.stop()).toBe(0);
      await expect(fetch(previewBaseUrl)).rejects.toThrow();
      expect(fs.readdirSync(tmpRoot)).toEqual(['ui']);
    } finally {
      if (!disposed) await hlg.dispose();
    }
  }, 60_000);
});

/** A listener that holds `port` on 127.0.0.1 (another program took it meanwhile). */
async function holdPort(port: number): Promise<net.Server> {
  const holder = net.createServer();
  await new Promise<void>((resolve, reject) => {
    holder.once('error', reject);
    holder.listen(port, '127.0.0.1', () => resolve());
  });
  return holder;
}

const portOf = (url: string) => Number(new URL(url).port);

describe('HlgProject.restart (M6): the same project, world, environment and port, a new server process', () => {
  async function harnessWorld() {
    const tmpRoot = await tmp('hlg-e2e-restart-');
    const ui = path.join(tmpRoot, 'ui');
    await fsp.mkdir(ui);
    await fsp.writeFile(path.join(ui, 'index.html'), '<!doctype html><title>halugraph test ui</title>');
    return { tmpRoot, ui, ledger: path.join(tmpRoot, 'servers.jsonl') };
  }

  it('keeps root, world, port, preview port, arguments and environment; the handle follows the new server; dispose stops it and removes everything', async () => {
    const { tmpRoot, ui, ledger } = await harnessWorld();
    // an argument and an environment variable the restarted server must get again (both show in /api/project)
    const hlg = await startProject({ uiDir: ui, tmpRoot, ledger, label: 'harness restart ✨', extraArgs: ['--max-attachment-mb', '3'], env: { HALUGRAPH_NO_TERMINAL: '1' } });
    let disposed = false;
    try {
      const before = { url: hlg.url, previewBaseUrl: hlg.previewBaseUrl, project: await hlg.api.get('/api/project') };
      expect(before.project).toMatchObject({ root: hlg.root, maxAttachmentBytes: 3 * 1024 * 1024, terminal: { available: false } });
      const instance = path.join(hlg.root, 'util', 'instance.json');
      expect(JSON.parse(await fsp.readFile(instance, 'utf8')).pid).toBe(before.project.pid);

      const result = await hlg.restart();
      expect(result).toEqual({ url: before.url, samePort: true });
      expect(pidAlive(before.project.pid), 'the old server stopped').toBe(false);
      expect(hlg.url).toBe(before.url);
      expect(hlg.previewBaseUrl).toBe(before.previewBaseUrl);
      const after = await hlg.api.get('/api/project');
      expect(after.pid).not.toBe(before.project.pid);
      expect(after).toMatchObject({ root: hlg.root, previewBaseUrl: before.previewBaseUrl, maxAttachmentBytes: 3 * 1024 * 1024, terminal: { available: false } });
      // the same HALUGRAPH_HOME and project: the new instance is registered over the old one
      expect(JSON.parse(await fsp.readFile(instance, 'utf8')).pid).toBe(after.pid);
      expect(hlg.output().match(/listening on http/g)).toHaveLength(2);
      // the leftover ledger knows the new server too (same world, its own label)
      expect(readLedger(ledger)).toEqual([
        { pid: before.project.pid, base: path.dirname(hlg.root), label: 'harness restart ✨' },
        { pid: after.pid, base: path.dirname(hlg.root), label: 'harness restart ✨ (restart 1)' },
      ]);
      // stop() + restart() works too, and stop() stays idempotent for the current server
      expect(await hlg.stop()).toBe(0);
      expect(await hlg.stop()).toBe(0);
      expect(await hlg.restart()).toEqual({ url: before.url, samePort: true });
      const third = await hlg.api.get('/api/project');
      expect(third.pid).not.toBe(after.pid);
      expect(readLedger(ledger).at(-1)?.label).toBe('harness restart ✨ (restart 2)');

      await hlg.dispose();
      disposed = true;
      expect(pidAlive(third.pid), 'dispose stopped the restarted server').toBe(false);
      await expect(fetch(before.url)).rejects.toThrow();
      expect(fs.readdirSync(tmpRoot).sort()).toEqual(['servers.jsonl', 'ui']);
    } finally {
      if (!disposed) await hlg.dispose();
    }
  }, 120_000);

  it('a port another program took meanwhile: a new preview port / main port (the handle follows); samePort: true refuses instead', async () => {
    const { tmpRoot, ui } = await harnessWorld();
    const hlg = await startProject({ uiDir: ui, tmpRoot });
    const held: net.Server[] = [];
    try {
      const port = portOf(hlg.url);
      const previewPort = portOf(hlg.previewBaseUrl);
      // the preview port is taken: the main port stays (the open page reconnects), the previews move
      await hlg.stop();
      held.push(await holdPort(previewPort));
      expect(await hlg.restart()).toEqual({ url: `http://127.0.0.1:${port}/`, samePort: true });
      expect(portOf(hlg.previewBaseUrl)).not.toBe(previewPort);
      expect(hlg.previewBaseUrl).toBe((await hlg.api.get('/api/project')).previewBaseUrl);

      // the main port is taken: samePort refuses with the reason; by default another port
      await hlg.stop();
      held.push(await holdPort(port));
      const refused = await hlg.restart({ samePort: true }).catch((e: Error) => e);
      expect(refused).toBeInstanceOf(Error);
      expect((refused as Error).message).toMatch(new RegExp(`port ${port} .*taken`));
      const moved = await hlg.restart();
      expect(moved.samePort).toBe(false);
      expect(portOf(moved.url)).not.toBe(port);
      expect(hlg.url).toBe(moved.url);
      expect((await hlg.api.get('/api/project')).root).toBe(hlg.root);
    } finally {
      await hlg.dispose();
      await Promise.all(held.map((h) => new Promise((r) => h.close(r))));
    }
    expect(fs.readdirSync(tmpRoot)).toEqual(['ui']);
  }, 120_000);

  it('a restart while the server still runs stops it first; restarts never overlap', async () => {
    const { tmpRoot, ui } = await harnessWorld();
    const hlg = await startProject({ uiDir: ui, tmpRoot });
    try {
      const first = (await hlg.api.get('/api/project')).pid;
      // two at once: they run one after the other (two different servers, never two at the same time)
      const [a, b] = await Promise.all([hlg.restart(), hlg.restart()]);
      expect(a.samePort && b.samePort).toBe(true);
      expect(pidAlive(first)).toBe(false);
      expect(hlg.output().match(/listening on http/g)).toHaveLength(3);
      expect((await hlg.api.get('/api/project')).pid).not.toBe(first);
    } finally {
      await hlg.dispose();
    }
  }, 120_000);
});

const PROJECT_TS = pathToFileURL(fileURLToPath(new URL('../../e2e/project.ts', import.meta.url))).href;

/**
 * Run `code` (an ES module with top-level await; `harness` = e2e/project.ts) in a separate "Playwright
 * worker" process, resolve with the first stdout line starting with `READY ` (its JSON payload). The
 * caller SIGKILLs it: no fixture teardown runs, exactly like a worker killed by a tool or CI timeout.
 */
function spawnWorker(code: string): Promise<{ worker: ReturnType<typeof spawn>; ready: any }> {
  const src = `const harness = await import(${JSON.stringify(PROJECT_TS)});\n${code}\nsetInterval(() => {}, 1000);`;
  const worker = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', src], { stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => (worker.kill('SIGKILL'), reject(new Error(`worker never got ready:\n${out}`))), 30_000);
    const onData = (d: Buffer) => {
      out += d.toString('utf8');
      const m = /^READY (.*)$/m.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve({ worker, ready: JSON.parse(m[1]) });
      }
    };
    worker.stdout!.on('data', onData);
    worker.stderr!.on('data', onData);
    worker.once('exit', (c) => (clearTimeout(timer), reject(new Error(`worker exited (${c}):\n${out}`))));
  });
}

describe('a server outlives nothing: when the process that launched it dies (even by SIGKILL)', () => {
  it('launchServer: the server stops', async () => {
    const { worker, ready } = await spawnWorker(
      `const l = await harness.launchServer({ args: ['-e', 'console.log("halugraph: listening on http://127.0.0.1:1"); setInterval(() => {}, 1000)'] });\n` +
        `console.log('READY ' + JSON.stringify({ pid: l.child.pid }));`,
    );
    try {
      expect(pidAlive(ready.pid)).toBe(true);
      worker.kill('SIGKILL');
      await waitFor(() => !pidAlive(ready.pid), 10_000);
    } finally {
      worker.kill('SIGKILL');
      if (pidAlive(ready.pid)) process.kill(ready.pid, 'SIGKILL');
    }
  }, 30_000);

  it('a server still starting (no SIGTERM handler yet) exits too and removes its folder', async () => {
    const dir = await tmp('hlg-e2e-orphan-');
    await fsp.writeFile(path.join(dir, 'gitconfig'), '');
    const { worker, ready } = await spawnWorker(
      `harness.launchServer({ args: ['-e', 'setInterval(() => {}, 1000)'], removeOnOrphan: ${JSON.stringify(dir)}, ` +
        `onSpawn: (c) => console.log('READY ' + JSON.stringify({ pid: c.pid })) }).catch(() => {});`,
    );
    try {
      worker.kill('SIGKILL');
      await waitFor(() => !pidAlive(ready.pid), 10_000);
      await waitFor(() => !fs.existsSync(dir), 5000);
    } finally {
      worker.kill('SIGKILL');
      if (pidAlive(ready.pid)) process.kill(ready.pid, 'SIGKILL');
    }
  }, 30_000);

  it('startProject: the real server stops and its temp world (project, HALUGRAPH_HOME) is removed', async () => {
    const tmpRoot = await tmp('hlg-e2e-harness-');
    const ui = path.join(tmpRoot, 'ui');
    await fsp.mkdir(ui);
    await fsp.writeFile(path.join(ui, 'index.html'), '<!doctype html><title>halugraph test ui</title>');
    const { worker, ready } = await spawnWorker(
      `const hlg = await harness.startProject({ uiDir: ${JSON.stringify(ui)}, tmpRoot: ${JSON.stringify(tmpRoot)} });\n` +
        `const { pid } = JSON.parse((await import('node:fs')).readFileSync(hlg.root + '/util/instance.json', 'utf8'));\n` +
        `console.log('READY ' + JSON.stringify({ url: hlg.url, pid }));`,
    );
    const pid: number = ready.pid;
    try {
      expect(pidAlive(pid)).toBe(true);
      expect(fs.readdirSync(tmpRoot).sort()).toHaveLength(2); // ui + the hlg-e2e-* world
      worker.kill('SIGKILL');
      await waitFor(() => fs.readdirSync(tmpRoot).length === 1, 15_000);
      expect(fs.readdirSync(tmpRoot)).toEqual(['ui']);
      await waitFor(() => !pidAlive(pid), 10_000);
      await expect(fetch(ready.url)).rejects.toThrow();
    } finally {
      worker.kill('SIGKILL');
      if (pidAlive(pid)) process.kill(pid, 'SIGKILL');
    }
  }, 60_000);
});

describe('the leftover guard (global-setup.ts teardown): nothing an e2e run starts outlives it', () => {
  const LISTEN = 'console.log("halugraph: listening on http://127.0.0.1:1"); setInterval(() => {}, 1000)';

  it('launchServer records each server — pid, temp world, label — in the ledger; nothing without one', async () => {
    const dir = await tmp('hlg-e2e-ledger-');
    const ledger = path.join(dir, 'servers.jsonl');
    const world = path.join(dir, 'world ✨');
    const a = await launchServer({ args: ['-e', LISTEN], removeOnOrphan: world, ledger, label: 'spec › test ✨' });
    const b = await launchServer({ args: ['-e', LISTEN], ledger: '' });
    try {
      expect(readLedger(ledger)).toEqual([{ pid: a.child.pid, base: world, label: 'spec › test ✨' }]);
    } finally {
      forceKill(a.child);
      forceKill(b.child);
    }
  });

  it('readLedger: skips garbage lines; a missing ledger is empty', async () => {
    const dir = await tmp('hlg-e2e-ledger-');
    const ledger = path.join(dir, 'servers.jsonl');
    expect(readLedger(ledger)).toEqual([]);
    await fsp.writeFile(ledger, ['{"pid":12,"base":"/tmp/x"}', 'garbage', '{"pid":"13","base":"/tmp/y"}', '{"pid":14}', '', '{"pid":15,"base":"/tmp/z","label":"t"}'].join('\n'));
    expect(readLedger(ledger)).toEqual([
      { pid: 12, base: '/tmp/x' },
      { pid: 15, base: '/tmp/z', label: 't' },
    ]);
  });

  it('findLeftovers: a process whose command line names a recorded world is found; a neighbour folder is not', async () => {
    const dir = await tmp('hlg-e2e-left-');
    const world = path.join(dir, 'hlg-e2e-abc');
    const inside = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', path.join(world, 'e2e project ✨')], { stdio: 'ignore', windowsHide: true });
    const neighbour = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', `${world}-other`], { stdio: 'ignore', windowsHide: true });
    try {
      await waitFor(() => pidAlive(inside.pid!) && pidAlive(neighbour.pid!));
      const found = findLeftovers([{ pid: 999_999_999, base: world }]);
      expect(found.map((l) => l.pid)).toEqual([inside.pid]);
      expect(found[0].why).toMatch(/command line/);
      forceKill(inside);
      await waitFor(() => !pidAlive(inside.pid!), 10_000);
      expect(findLeftovers([{ pid: 999_999_999, base: world }])).toEqual([]);
    } finally {
      forceKill(inside);
      forceKill(neighbour);
    }
  }, 60_000);

  // Linux reads every process's environment (/proc/<pid>/environ): a terminal's shell and whatever it runs
  // inherit HOME=<world> from the server — even when their command line names nothing. Windows cannot read
  // another process's environment: its counterpart is the pseudo-console check in the real-server test below.
  it.runIf(process.platform === 'linux')('Linux: a process whose ENVIRONMENT points into a recorded world is found (a terminal child)', async () => {
    const dir = await tmp('hlg-e2e-left-');
    const world = path.join(dir, 'hlg-e2e-env');
    const child = spawn('sleep', ['30'], { stdio: 'ignore', env: { ...process.env, HOME: world } });
    const other = spawn('sleep', ['30'], { stdio: 'ignore', env: { ...process.env, HOME: `${world}-other` } });
    try {
      await waitFor(() => pidAlive(child.pid!) && pidAlive(other.pid!));
      const found = findLeftovers([{ pid: 999_999_999, base: world }]);
      expect(found.map((l) => l.pid)).toEqual([child.pid]);
      expect(found[0].why).toMatch(/environment/);
    } finally {
      child.kill('SIGKILL');
      other.kill('SIGKILL');
    }
  });

  it('a real server with a terminal open: server, shell (and on Windows its pseudo console) are found; after dispose nothing is', async () => {
    const tmpRoot = await tmp('hlg-e2e-harness-');
    const ledger = path.join(tmpRoot, 'servers.jsonl');
    const ui = path.join(tmpRoot, 'ui');
    await fsp.mkdir(ui);
    await fsp.writeFile(path.join(ui, 'index.html'), '<!doctype html><title>halugraph test ui</title>');
    const hlg = await startProject({ uiDir: ui, tmpRoot, ledger, label: 'harness test' });
    try {
      const html = await (await fetch(hlg.url)).text();
      const token = /name="halugraph-terminal-token" content="([^"]+)"/.exec(html)?.[1];
      expect(token, 'the terminal token in the page').toBeTruthy();
      const res = await fetch(new URL('api/terminals', hlg.url), { method: 'POST', headers: { 'content-type': 'application/json', 'x-halugraph-terminal-token': token! }, body: JSON.stringify({ cols: 80, rows: 24 }) });
      expect(res.status, await res.clone().text()).toBe(200);
      const entries = readLedger(ledger);
      expect(entries).toHaveLength(1);
      expect(entries[0].label).toBe('harness test');
      let found: ReturnType<typeof findLeftovers> = [];
      await waitFor(() => {
        found = findLeftovers(entries);
        return found.some((l) => l.pid === entries[0].pid) && found.length >= 2 && (!WIN || found.some((l) => /conhost|OpenConsole/i.test(l.name)));
      }, 20_000).catch(() => undefined);
      expect(found.map((l) => `${l.name}: ${l.why}`).join('\n')).toMatch(WIN ? /conhost|OpenConsole/i : /environment/);
      expect(found.some((l) => l.pid === entries[0].pid), 'the server itself').toBe(true);
    } finally {
      await hlg.dispose();
    }
    await assertNoLeftovers(ledger, { graceMs: 10_000 });
  }, 90_000);

  // *(M6)* the MCP relay runs as `node tools/cmd/halugraph-mcp.mjs` in the project (a relative path, like
  // .mcp.json says): its command line names no world, and Windows cannot read its environment — so the
  // fake agent's driver records its pid (with the command, against pid reuse) and the guard checks those
  it('findLeftovers: a process recorded by pid and command (the MCP relay: its command line names no path) is found while it runs that command — never a pid that now runs something else', async () => {
    const dir = await tmp('hlg-e2e-left-');
    const world = path.join(dir, 'hlg-e2e-relay');
    const project = path.join(dir, 'elsewhere ✨');
    await fsp.mkdir(path.join(project, 'tools', 'cmd'), { recursive: true });
    await fsp.writeFile(path.join(project, 'tools', 'cmd', 'halugraph-mcp.mjs'), 'setInterval(() => {}, 1000);\n');
    const ledger = path.join(dir, 'servers.jsonl');
    const server: LedgerEntry = { pid: 999_999_999, base: world, label: 'spec › the server' };
    const relay = spawn(process.execPath, ['tools/cmd/halugraph-mcp.mjs'], { cwd: project, stdio: 'ignore', windowsHide: true });
    try {
      await waitFor(() => pidAlive(relay.pid!));
      // nothing about it names the world: without a record the guard cannot see it
      expect(findLeftovers([server]).map((l) => l.pid)).not.toContain(relay.pid);
      // recorded (the ledger keeps the command): found, with the record's label
      recordProcess(ledger, { pid: relay.pid!, base: world, label: 'spec › its MCP relay', command: 'halugraph-mcp.mjs' });
      const entries = readLedger(ledger);
      expect(entries).toEqual([{ pid: relay.pid, base: world, label: 'spec › its MCP relay', command: 'halugraph-mcp.mjs' }]);
      let found: ReturnType<typeof findLeftovers> = [];
      await waitFor(() => (found = findLeftovers([server, ...entries])).length > 0, 20_000).catch(() => undefined);
      expect(found.map((l) => l.pid)).toEqual([relay.pid]);
      expect(found[0]).toMatchObject({ label: 'spec › its MCP relay' });
      expect(found[0].why).toMatch(/recorded/);
      expect(found[0].commandLine).toContain('halugraph-mcp.mjs');
      // the pid now runs something else (reused): not ours
      expect(findLeftovers([server, { pid: relay.pid!, base: world, command: 'some-other-tool.mjs' }])).toEqual([]);
      forceKill(relay);
      await waitFor(() => !pidAlive(relay.pid!), 10_000);
      expect(findLeftovers([server, ...entries])).toEqual([]);
    } finally {
      forceKill(relay);
    }
  }, 60_000);

  it('a real server with the fake MCP agent: the agent and its relay are found (the relay by its record — on Windows nothing else names it); after they stop nothing is', async () => {
    const tmpRoot = await tmp('hlg-e2e-harness-');
    const ledger = path.join(tmpRoot, 'servers.jsonl');
    const ui = path.join(tmpRoot, 'ui');
    await fsp.mkdir(ui);
    await fsp.writeFile(path.join(ui, 'index.html'), '<!doctype html><title>halugraph test ui</title>');
    const hlg = await startProject({ uiDir: ui, tmpRoot, ledger, label: 'harness mcp test' });
    let agent: McpAgent | null = null;
    try {
      agent = startMcpAgent({ root: hlg.root, ledger, label: 'harness mcp test' });
      const relayPid = Number((await agent.waitFor((s) => s.step === 'relay', { what: 'the relay pid' })).pid);
      await agent.waitFor((s) => s.step === 'called' && s.tool === 'hello', { what: 'hello' });
      expect(relayPid).toBeGreaterThan(0);
      const entries = readLedger(ledger);
      expect(entries.filter((e) => e.command).map((e) => [e.pid, e.label, e.command])).toEqual([
        [agent.child.pid, 'harness mcp test › fake MCP agent', 'mcp-agent.mjs'],
        [relayPid, 'harness mcp test › fake MCP agent › its MCP relay', 'halugraph-mcp.mjs'],
      ]);
      const found = findLeftovers(entries);
      expect(found.map((l) => l.pid)).toEqual(expect.arrayContaining([entries[0].pid, agent.child.pid, relayPid]));
      // Linux also sees the relay's HOME=<world>; Windows only has the record
      const withoutRecords = findLeftovers(entries.filter((e) => !e.command)).map((l) => l.pid);
      if (WIN) expect(withoutRecords, 'Windows: only the record names the relay').not.toContain(relayPid);
      else expect(withoutRecords, 'Linux: its environment (HOME=<world>) names it too').toContain(relayPid);
      expect(await agent.stop()).toBe(0);
      await waitFor(() => !pidAlive(relayPid), 10_000);
    } finally {
      await agent?.stop();
      await hlg.dispose();
    }
    await assertNoLeftovers(ledger, { graceMs: 10_000 });
  }, 90_000);

  it('assertNoLeftovers: gives stragglers the grace period, then ends what is left and throws naming it and its test', async () => {
    const dir = await tmp('hlg-e2e-left-');
    const ledger = path.join(dir, 'servers.jsonl');
    const world = path.join(dir, 'hlg-e2e-late');
    await fsp.writeFile(ledger, `${JSON.stringify({ pid: 999_999_999, base: world, label: 'spec › the leaky test' })}\n`);
    // ends by itself within the grace period: no error
    const quick = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 700)', world], { stdio: 'ignore', windowsHide: true });
    await waitFor(() => pidAlive(quick.pid!));
    await assertNoLeftovers(ledger, { graceMs: 8000 });
    // never ends: killed, and the error names it
    const stuck = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', world], { stdio: 'ignore', windowsHide: true });
    try {
      await waitFor(() => pidAlive(stuck.pid!));
      const err = await assertNoLeftovers(ledger, { graceMs: 1500 }).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain(String(stuck.pid));
      expect((err as Error).message).toContain('spec › the leaky test');
      await waitFor(() => !pidAlive(stuck.pid!), 10_000);
    } finally {
      forceKill(stuck);
    }
    // a run without a ledger has nothing to check
    await assertNoLeftovers(path.join(dir, 'none.jsonl'), { graceMs: 0 });
  }, 60_000);
});

describe('prepareRun (global-setup.ts): the run\'s ledger and UI build folders, and their teardown', () => {
  const good = (out: string) => fs.writeFileSync(path.join(out, 'index.html'), '<!doctype html>');
  const noLeftovers = async () => undefined;

  it('builds the UI into a fresh folder, tells the workers both folders; the teardown checks the ledger and removes both', async () => {
    const root = await tmp('hlg-e2e-run-');
    const env: NodeJS.ProcessEnv = {};
    const checked: string[] = [];
    const teardown = await prepareRun({ build: good, env, tmpRoot: root, leftovers: async (l) => void checked.push(l) });
    expect(fs.existsSync(path.join(env.HALUGRAPH_E2E_UI_DIR!, 'index.html'))).toBe(true);
    expect(path.dirname(env.HALUGRAPH_E2E_LEDGER!)).not.toBe(env.HALUGRAPH_E2E_UI_DIR);
    expect(fs.readdirSync(root).sort()).toEqual([path.basename(path.dirname(env.HALUGRAPH_E2E_LEDGER!)), path.basename(env.HALUGRAPH_E2E_UI_DIR!)].sort());
    await teardown();
    expect(checked).toEqual([env.HALUGRAPH_E2E_LEDGER]);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('reuses a given UI build (HALUGRAPH_E2E_UI_DIR with an index.html): no build, and the teardown keeps it', async () => {
    const root = await tmp('hlg-e2e-run-');
    const given = await tmp('hlg-e2e-given-');
    good(given);
    const env: NodeJS.ProcessEnv = { HALUGRAPH_E2E_UI_DIR: given };
    let built = 0;
    const teardown = await prepareRun({ build: () => void built++, env, tmpRoot: root, leftovers: noLeftovers });
    expect(built).toBe(0);
    expect(env.HALUGRAPH_E2E_UI_DIR).toBe(given);
    await teardown();
    expect(fs.existsSync(path.join(given, 'index.html'))).toBe(true);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  // seen: a UI that did not build left an empty hlg-e2e-ledger-* and hlg-e2e-ui-* in the temp folder per run
  for (const [what, build, message] of [
    ['a build that fails', () => {
      throw new Error('vite: build failed ✨');
    }, 'vite: build failed ✨'],
    ['a build that writes no index.html', () => undefined, 'has no index.html'],
  ] as const) {
    it(`${what}: the error goes up and neither folder is left behind`, async () => {
      const root = await tmp('hlg-e2e-run-');
      const env: NodeJS.ProcessEnv = {};
      const err = await prepareRun({ build, env, tmpRoot: root, leftovers: noLeftovers }).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain(message);
      expect(fs.readdirSync(root)).toEqual([]);
      expect(env.HALUGRAPH_E2E_UI_DIR).toBeUndefined();
    });
  }
});

describe('dismissTutorialInvitation (the fixture\'s browser init script)', () => {
  function fakeEnv(origin: string, initial: Record<string, string> = {}, opts: { throwing?: boolean } = {}) {
    const store = new Map(Object.entries(initial));
    const localStorage = {
      getItem: (k: string) => {
        if (opts.throwing) throw new Error('SecurityError: storage disabled');
        return store.has(k) ? store.get(k)! : null;
      },
      setItem: (k: string, v: string) => {
        if (opts.throwing) throw new Error('SecurityError: storage disabled');
        store.set(k, v);
      },
    };
    return { env: { location: { origin }, localStorage }, store };
  }
  const arg = { origin: 'http://127.0.0.1:41234', key: TUTORIAL_STORAGE_KEY };

  it('uses the UI\'s tutorial key', () => {
    expect(TUTORIAL_STORAGE_KEY).toBe('halugraph.tutorial.v1');
  });

  it('marks the invitation dismissed on a first visit to the UI origin', () => {
    const { env, store } = fakeEnv('http://127.0.0.1:41234');
    dismissTutorialInvitation(arg, env);
    expect(store.get(TUTORIAL_STORAGE_KEY)).toBe('dismissed');
  });

  it('never overwrites tutorial progress (reloads keep a started tour)', () => {
    for (const progress of ['{"step":3}', 'done', '', 'dismissed']) {
      const { env, store } = fakeEnv('http://127.0.0.1:41234', { [TUTORIAL_STORAGE_KEY]: progress });
      dismissTutorialInvitation(arg, env);
      expect(store.get(TUTORIAL_STORAGE_KEY), JSON.stringify(progress)).toBe(progress);
    }
  });

  it('leaves other origins alone (the preview origin belongs to the builds)', () => {
    for (const origin of ['http://127.0.0.1:41235', 'http://localhost:41234', 'null', 'https://127.0.0.1:41234']) {
      const { env, store } = fakeEnv(origin);
      dismissTutorialInvitation(arg, env);
      expect(store.size, origin).toBe(0);
    }
  });

  it('does not throw when storage is unavailable', () => {
    const { env } = fakeEnv('http://127.0.0.1:41234', {}, { throwing: true });
    expect(() => dismissTutorialInvitation(arg, env)).not.toThrow();
  });

  it('is self-contained, so Playwright can serialize it into the page', () => {
    // addInitScript sends fn.toString(): no imports or module-level references may be used inside
    const fn = new Function(`return (${dismissTutorialInvitation.toString()})`)() as typeof dismissTutorialInvitation;
    const { env, store } = fakeEnv('http://127.0.0.1:41234');
    fn(arg, env);
    expect(store.get(TUTORIAL_STORAGE_KEY)).toBe('dismissed');
  });
});

describe('rememberFullEditor (the fixture\'s browser init script for the view)', () => {
  const arg = { origin: 'http://127.0.0.1:41234', key: VIEW_STORAGE_KEY, root: '/tmp/my project ✨' };
  function env(origin: string, stored: string | null = null) {
    let value = stored;
    return { env: { location: { origin }, localStorage: { getItem: () => value, setItem: (_k: string, v: string) => void (value = v) } }, value: () => value };
  }

  it('remembers the full editor for the project, as the UI reads it', () => {
    const e = env(arg.origin);
    // serialized, as Playwright does it: self-contained
    (new Function(`return (${rememberFullEditor.toString()})`)() as typeof rememberFullEditor)(arg, e.env);
    expect(VIEW_STORAGE_KEY).toBe('halugraph.view.v1');
    expect(JSON.parse(e.value()!)).toEqual({ v: 1, projects: { [arg.root]: { view: 'full', shown: [], at: 1 } } });
  });

  it('leaves a stored view and other origins alone', () => {
    const stored = env(arg.origin, '{"v":1}');
    rememberFullEditor(arg, stored.env);
    expect(stored.value()).toBe('{"v":1}');
    const preview = env('http://127.0.0.1:41235');
    rememberFullEditor(arg, preview.env);
    expect(preview.value()).toBeNull();
  });
});

describe('rememberPhoneLayout (the fixture\'s browser init script for the phone form)', () => {
  it('stores the choice on the UI origin only, and never over another', () => {
    const arg = { origin: 'http://127.0.0.1:41234', key: PHONE_LAYOUT_STORAGE_KEY, choice: 'never' as const };
    const run = (origin: string, stored: string | null) => {
      let value = stored;
      // serialized, as Playwright does it: self-contained
      (new Function(`return (${rememberPhoneLayout.toString()})`)() as typeof rememberPhoneLayout)(arg, { location: { origin }, localStorage: { getItem: () => value, setItem: (_k, v) => void (value = v) } });
      return value;
    };
    expect(PHONE_LAYOUT_STORAGE_KEY).toBe(PHONE_LAYOUT_KEY);
    expect(run(arg.origin, null)).toBe('never');
    expect(run(arg.origin, 'always')).toBe('always');
    expect(run('http://127.0.0.1:41235', null)).toBeNull();
  });
});

describe('uiLoadProblem (the fixture names a page that ran without the app\'s own files)', () => {
  const ui = 'http://127.0.0.1:64667/';

  it('is null when nothing failed', () => {
    expect(uiLoadProblem(ui, [])).toBeNull();
  });

  it('names a UI file that failed to load, with the network error and what it means', () => {
    // seen on real Windows: the stylesheet failed, the page rendered without layout, a click timed out 60 s later
    const problem = uiLoadProblem(ui, [{ url: 'http://127.0.0.1:64667/assets/index-Z9sNIp69.css', failure: 'net::ERR_NO_BUFFER_SPACE' }]);
    expect(problem).toContain('/assets/index-Z9sNIp69.css (net::ERR_NO_BUFFER_SPACE)');
    expect(problem).toMatch(/not a halugraph bug/);
    expect(problem).toMatch(/WSAENOBUFS/);
  });

  it('lists every failed UI file (document, scripts, fonts), without the query string noise', () => {
    const problem = uiLoadProblem(ui, [
      { url: 'http://127.0.0.1:64667/', failure: 'net::ERR_CONNECTION_RESET' },
      { url: 'http://127.0.0.1:64667/assets/index.js?v=1', failure: 'net::ERR_INSUFFICIENT_RESOURCES' },
    ])!;
    expect(problem).toContain('/ (net::ERR_CONNECTION_RESET)');
    expect(problem).toContain('/assets/index.js?v=1 (net::ERR_INSUFFICIENT_RESOURCES)');
  });

  it('ignores what tests do on purpose: aborted loads (navigation, reload), API and WebSocket calls, other origins', () => {
    expect(
      uiLoadProblem(ui, [
        { url: 'http://127.0.0.1:64667/assets/index.css', failure: 'net::ERR_ABORTED' },
        { url: 'http://127.0.0.1:64667/api/state', failure: 'net::ERR_CONNECTION_REFUSED' },
        { url: 'http://127.0.0.1:64667/ws', failure: 'net::ERR_CONNECTION_REFUSED' },
        { url: 'http://127.0.0.1:64668/preview/latest/index.html', failure: 'net::ERR_BLOCKED_BY_RESPONSE' },
        { url: 'http://localhost:64667/assets/index.css', failure: 'net::ERR_CONNECTION_REFUSED' },
        { url: 'not a url', failure: 'net::ERR_FAILED' },
      ]),
    ).toBeNull();
  });

  it('treats an unknown failure text as a failure too', () => {
    expect(uiLoadProblem(ui, [{ url: 'http://127.0.0.1:64667/docs/user/index.md', failure: null }])).toContain('/docs/user/index.md (unknown error)');
  });
});

describe('playwright.config.ts', () => {
  const saved = process.env.PW_OUTPUT_DIR;
  afterEach(() => {
    if (saved === undefined) delete process.env.PW_OUTPUT_DIR;
    else process.env.PW_OUTPUT_DIR = saved;
    vi.resetModules();
  });
  async function load() {
    vi.resetModules();
    return (await import('../../playwright.config')).default;
  }

  it('writes artifacts to PW_OUTPUT_DIR when set (parallel runs in one checkout must not share test-results/)', async () => {
    process.env.PW_OUTPUT_DIR = path.join(os.tmpdir(), 'hlg pw ✨ out');
    expect((await load()).outputDir).toBe(path.join(os.tmpdir(), 'hlg pw ✨ out'));
  });

  it('defaults to test-results (also for an empty PW_OUTPUT_DIR)', async () => {
    delete process.env.PW_OUTPUT_DIR;
    expect((await load()).outputDir).toBe('test-results');
    process.env.PW_OUTPUT_DIR = '';
    expect((await load()).outputDir).toBe('test-results');
  });

  it('keeps the global setup registered', async () => {
    expect((await load()).globalSetup).toBe('./e2e/global-setup.ts');
  });

  it('the browser never uses the machine\'s sound output (a stalled sound server delayed `playing` past the test timeouts)', async () => {
    // Without the flag Chromium plays through the real device (Linux: the PulseAudio server, WSL: WSLg's
    // RDP sink; Windows: the default device). A sound server that does not answer delays `playing` by
    // Chromium's connect timeout (5 s measured, per stream) — an audio test then fails under load.
    expect(BROWSER_ARGS).toContain('--disable-audio-output');
    expect((await load()).use?.launchOptions?.args).toEqual(BROWSER_ARGS);
  });

  it('a spec that sets its own launch options keeps the shared browser flags (test.use replaces launchOptions)', () => {
    const dir = path.join(REPO_ROOT, 'e2e');
    const specs = fs.readdirSync(dir).filter((f) => f.endsWith('.spec.ts'));
    expect(specs.length).toBeGreaterThan(10);
    for (const f of specs) {
      const text = fs.readFileSync(path.join(dir, f), 'utf8');
      if (/launchOptions\s*:/.test(text)) expect(text, f).toMatch(/args:\s*\[\s*\.\.\.BROWSER_ARGS\b/);
    }
  });
});
