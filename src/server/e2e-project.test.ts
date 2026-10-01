/**
 * The Playwright harness helpers in e2e/project.ts (used by e2e/fixtures.ts), tested with vitest: they
 * start real servers and must never leak a process or a temp folder, even when a start fails.
 *
 * This file lives here because vitest does not collect from e2e/ (Playwright's testDir, whose default
 * testMatch would pick up a *.test.ts there).
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BROWSER_ARGS, TUTORIAL_STORAGE_KEY, assertNoLeftovers, dismissTutorialInvitation, findLeftovers, launchServer, readLedger, requestStop, startProject, uiLoadProblem, waitForExit } from '../../e2e/project';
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
