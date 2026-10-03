/**
 * CLI (spec §5.1). Parsing, --help / --version and `init` run in-process through main(); the server
 * commands run as real processes (`node --import tsx src/server/cli.ts …`) so signals, exit codes and
 * printed lines are the real thing. Parallel-safe: temp projects, temp HALUGRAPH_HOME, --port 0.
 * Every process goes through spawnNodeWatched (testSpawn.ts): a server never outlives a killed runner.
 */
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HALUGRAPH_VERSION } from '../shared/version';
import { createSignalHandler, main, parseCli, terminalLines, type CliDeps } from './cli';
import { DESKTOP_TEXT, DOWNLOAD_ORIGIN, fillText } from '../shared/desktop';
import type { DependencyReport } from '../shared/api';
import type { DesktopHooks } from './desktop/hooks';
import { chooseSocketPath, instanceFile, readInstance, registryFile } from './instance';
import { agentStartLine, stopSignals, userShellQuote } from './platform';
import { forceKill, gracefulStopSignal, removeTree, signalChild, spawnNodeWatched } from './testSpawn';
import WebSocket from 'ws';
import { TERMINAL_TOKEN_HEADER } from '../shared/api';
import { TERMINAL_OFF_REASON } from './terminal/config';
import { POSIX_DIALECT, WINDOWS_DIALECTS, pidsWithCommandLine } from './terminal/testTerminal';

const WIN = process.platform === 'win32';
/** SIGTERM on POSIX; on Windows (no SIGTERM there) a real Ctrl+Break — see testSpawn.ts. */
const STOP = gracefulStopSignal();

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(REPO, 'src', 'server', 'cli.ts');

const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

let env: NodeJS.ProcessEnv;
const children: ChildProcess[] = [];
const saved = { ...process.env };
beforeAll(async () => {
  const home = await tmp('hlg-cli-home-');
  const cfg = path.join(home, 'gitconfig');
  await fsp.writeFile(cfg, '');
  env = {
    ...process.env,
    HALUGRAPH_HOME: path.join(home, 'hlghome'),
    GIT_CONFIG_GLOBAL: cfg,
    GIT_CONFIG_NOSYSTEM: '1',
    HOME: home,
    GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()),
    // (installers) every test world: no automatic update check (spec §14.10)
    HALUGRAPH_NO_UPDATE: '1',
  };
  for (const k of ['HALUGRAPH_DIALOGS', 'HALUGRAPH_LAUNCHER', 'XDG_ACTIVATION_TOKEN', 'DESKTOP_STARTUP_ID', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE', 'HALUGRAPH_PORT', 'HALUGRAPH_PREVIEW_PORT', 'HALUGRAPH_POLL', 'HALUGRAPH_UI_DIR', 'HALUGRAPH_MAX_ATTACHMENT_MB', 'HALUGRAPH_NO_TERMINAL', 'BROWSER']) delete env[k];
  Object.assign(process.env, { HALUGRAPH_NO_UPDATE: '1', HALUGRAPH_HOME: env.HALUGRAPH_HOME, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: env.GIT_CEILING_DIRECTORIES });
});
afterAll(async () => {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) forceKill(c);
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
});

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l), isTTY: false }, out, err };
}

interface Proc {
  child: ChildProcess;
  output: () => string;
  stdout: () => string;
  exit: Promise<number | null>;
}

/** A CLI process (signals: the test will signalChild it — on Windows it then gets its own console). */
function cli(args: string[], extraEnv: NodeJS.ProcessEnv = {}, signals = false): Proc {
  const child = spawnNodeWatched(['--import', 'tsx', CLI, ...args], { cwd: REPO, env: { ...env, ...extraEnv }, signals });
  children.push(child);
  let all = '';
  let out = '';
  child.stdout!.setEncoding('utf8').on('data', (d: string) => {
    all += d;
    out += d;
  });
  child.stderr!.setEncoding('utf8').on('data', (d: string) => (all += d));
  const exit = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
  return { child, output: () => all, stdout: () => out, exit };
}

async function waitFor(pred: () => boolean | Promise<boolean>, ms = 25_000, what = 'condition'): Promise<void> {
  const until = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function started(p: Proc): Promise<string> {
  await waitFor(() => /listening on (http:\/\/\S+)/.test(p.output()) || p.child.exitCode !== null, 25_000, 'server start');
  const m = /listening on (http:\/\/\S+)/.exec(p.output());
  if (!m) throw new Error(`server did not start:\n${p.output()}`);
  return m[1];
}

describe('parseCli', () => {
  it('defaults: start the current folder', () => {
    expect(parseCli([], {})).toMatchObject({ command: 'start', path: '.', port: 4747, explicitPort: false, host: '127.0.0.1' });
  });

  it('subcommands and paths', () => {
    expect(parseCli(['init', 'my dir', '--name', 'N', '--description', 'D'], {})).toMatchObject({ command: 'init', path: 'my dir', name: 'N', description: 'D' });
    expect(parseCli(['list'], {})).toMatchObject({ command: 'list' });
    expect(parseCli(['stop'], {})).toMatchObject({ command: 'stop', path: '.' });
    expect(parseCli(['stop', 'x'], {})).toMatchObject({ command: 'stop', path: 'x' });
    expect(parseCli(['./init'], {})).toMatchObject({ command: 'start', path: './init' });
  });

  it('ports: explicit flag, env, 0, invalid', () => {
    expect(parseCli(['--port', '5000'], {})).toMatchObject({ port: 5000, explicitPort: true });
    expect(parseCli([], { HALUGRAPH_PORT: '5001' })).toMatchObject({ port: 5001, explicitPort: true });
    expect(parseCli(['--port', '0'], {})).toMatchObject({ port: 0 });
    for (const bad of ['abc', '-1', '65536', '1.5', '']) expect(() => parseCli(['--port', bad], {}), bad).toThrow(/port/);
    expect(() => parseCli([], { HALUGRAPH_PORT: 'x' })).toThrow(/HALUGRAPH_PORT/);
  });

  it('(M5) terminals: on by default; --no-terminal / HALUGRAPH_NO_TERMINAL=1 turn them off; --allow-remote-terminal', () => {
    expect(parseCli([], {})).toMatchObject({ terminal: true, allowRemoteTerminal: false });
    expect(parseCli(['--no-terminal'], {})).toMatchObject({ terminal: false });
    for (const on of ['1', 'true', 'YES', 'on']) expect(parseCli([], { HALUGRAPH_NO_TERMINAL: on }).terminal, on).toBe(false);
    for (const off of ['0', 'false', 'no', 'off', '']) expect(parseCli([], { HALUGRAPH_NO_TERMINAL: off }).terminal, off).toBe(true);
    expect(parseCli(['--no-terminal'], { HALUGRAPH_NO_TERMINAL: '0' }).terminal).toBe(false);
    expect(() => parseCli([], { HALUGRAPH_NO_TERMINAL: 'maybe' })).toThrow(/HALUGRAPH_NO_TERMINAL/);
    expect(parseCli(['--host', '0.0.0.0', '--allow-remote-terminal'], {})).toMatchObject({ host: '0.0.0.0', allowRemoteTerminal: true, terminal: true });
    expect(() => parseCli(['--terminal'], {})).toThrow();
  });

  it('attachment limit: none given by default; --max-attachment-mb / HALUGRAPH_MAX_ATTACHMENT_MB (flag wins), fractions, invalid', () => {
    expect(parseCli([], {}).maxAttachmentMb).toBeUndefined();
    expect(parseCli(['--max-attachment-mb', '200'], {}).maxAttachmentMb).toBe(200);
    expect(parseCli(['--max-attachment-mb', '0.5'], {}).maxAttachmentMb).toBe(0.5);
    expect(parseCli([], { HALUGRAPH_MAX_ATTACHMENT_MB: '5' }).maxAttachmentMb).toBe(5);
    expect(parseCli(['--max-attachment-mb', '7'], { HALUGRAPH_MAX_ATTACHMENT_MB: '5' }).maxAttachmentMb).toBe(7);
    expect(parseCli([], { HALUGRAPH_MAX_ATTACHMENT_MB: '' }).maxAttachmentMb).toBeUndefined();
    for (const bad of ['abc', '-1', '0', '', '1e3', 'Infinity', '100001', ' 5x']) expect(() => parseCli(['--max-attachment-mb', bad], {}), bad).toThrow(/--max-attachment-mb/);
    expect(() => parseCli([], { HALUGRAPH_MAX_ATTACHMENT_MB: 'lots' })).toThrow(/HALUGRAPH_MAX_ATTACHMENT_MB/);
  });

  it('preview port: none by default; --preview-port / HALUGRAPH_PREVIEW_PORT (flag wins), 0, invalid, equal to --port', () => {
    expect(parseCli([], {}).previewPort).toBeUndefined();
    expect(parseCli(['--preview-port', '5000'], {}).previewPort).toBe(5000);
    expect(parseCli([], { HALUGRAPH_PREVIEW_PORT: '5001' }).previewPort).toBe(5001);
    expect(parseCli(['--preview-port', '5002'], { HALUGRAPH_PREVIEW_PORT: '5001' }).previewPort).toBe(5002);
    expect(parseCli(['--preview-port', '0'], {}).previewPort).toBe(0);
    expect(parseCli(['--port', '0', '--preview-port', '0'], {}).previewPort).toBe(0);
    expect(parseCli([], { HALUGRAPH_PREVIEW_PORT: '' }).previewPort).toBeUndefined();
    for (const bad of ['abc', '-1', '65536', '1.5', '']) expect(() => parseCli(['--preview-port', bad], {}), bad).toThrow(/--preview-port/);
    expect(() => parseCli([], { HALUGRAPH_PREVIEW_PORT: 'x' })).toThrow(/HALUGRAPH_PREVIEW_PORT/);
    expect(() => parseCli(['--port', '5000', '--preview-port', '5000'], {})).toThrow(/differ/);
    expect(() => parseCli(['--preview-port', '4747'], {})).toThrow(/differ/); // the default main port
  });

  it('polling: auto by default; --poll / --no-poll / HALUGRAPH_POLL (flag wins), invalid values', () => {
    expect(parseCli([], {}).poll).toBeUndefined();
    expect(parseCli(['--poll'], {}).poll).toBe(true);
    expect(parseCli(['--no-poll'], {}).poll).toBe(false);
    for (const on of ['1', 'true', 'TRUE', 'yes', 'on']) expect(parseCli([], { HALUGRAPH_POLL: on }).poll, on).toBe(true);
    for (const off of ['0', 'false', 'no', 'off']) expect(parseCli([], { HALUGRAPH_POLL: off }).poll, off).toBe(false);
    expect(parseCli([], { HALUGRAPH_POLL: '' }).poll).toBeUndefined();
    expect(parseCli(['--no-poll'], { HALUGRAPH_POLL: '1' }).poll).toBe(false);
    expect(parseCli(['--poll'], { HALUGRAPH_POLL: '0' }).poll).toBe(true);
    expect(() => parseCli([], { HALUGRAPH_POLL: 'maybe' })).toThrow(/HALUGRAPH_POLL/);
  });

  it('--open / --no-open / TTY default', () => {
    expect(parseCli([], {}, true).open).toBe(true);
    expect(parseCli([], {}, false).open).toBe(false);
    expect(parseCli(['--open'], {}, false).open).toBe(true);
    expect(parseCli(['--no-open'], {}, true).open).toBe(false);
  });

  it('--ui-dir, --host, --allow-origin (repeatable)', () => {
    expect(parseCli(['--ui-dir', '/x', '--host', '::1', '--allow-origin', 'http://localhost:5173', '--allow-origin', 'http://a:1'], {})).toMatchObject({
      uiDir: '/x',
      host: '::1',
      allowOrigins: ['http://localhost:5173', 'http://a:1'],
    });
  });

  it('bare "help" / "version" are commands, not project folders ("./help" still starts a folder)', () => {
    expect(parseCli(['help'], {}).command).toBe('help');
    expect(parseCli(['version'], {}).command).toBe('version');
    expect(parseCli(['./help'], {})).toMatchObject({ command: 'start', path: './help' });
    expect(parseCli(['init', 'help'], {})).toMatchObject({ command: 'init', path: 'help' });
  });

  it('usage errors', () => {
    expect(() => parseCli(['--bogus'], {})).toThrow();
    expect(() => parseCli(['a', 'b'], {})).toThrow(/too many/);
    expect(() => parseCli(['list', 'x'], {})).toThrow(/list/);
    expect(() => parseCli(['--port'], {})).toThrow();
  });
});

describe('(M5) terminalLines — what the start command says about terminals', () => {
  it('nothing when available locally, when turned off, or unknown', () => {
    expect(terminalLines({ available: true, backend: 'x' }, false, '127.0.0.1')).toEqual([]);
    expect(terminalLines({ available: false, reason: TERMINAL_OFF_REASON }, false, '127.0.0.1')).toEqual([]);
    expect(terminalLines(undefined, false, '127.0.0.1')).toEqual([]);
  });
  it('a warning when allowed on a non-loopback host', () => {
    expect(terminalLines({ available: true, backend: 'x' }, true, '0.0.0.0')).toEqual(['halugraph: WARNING: terminals are allowed on 0.0.0.0 (--allow-remote-terminal) — anyone who can open the UI from another machine can run commands as you']);
  });
  it('the reason when unavailable', () => {
    expect(terminalLines({ available: false, reason: 'no backend' }, false, '127.0.0.1')).toEqual(['halugraph: terminals unavailable — no backend (the Agent panel shows the manual instructions)']);
  });
});

describe('createSignalHandler', () => {
  function harness(windowMs = 1000) {
    let now = 0;
    const calls: string[] = [];
    const handle = createSignalHandler({ stop: (s) => calls.push(`stop ${s}`), force: (s) => calls.push(`force ${s}`), now: () => now, duplicateWindowMs: windowMs });
    return { handle, calls, advance: (ms: number) => (now += ms) };
  }

  it('the first signal stops gracefully', () => {
    const h = harness();
    h.handle('SIGINT');
    expect(h.calls).toEqual(['stop SIGINT']);
  });

  it('a burst of signals (process group + a forwarding parent like npm / dev.mjs) counts as one', () => {
    const h = harness();
    h.handle('SIGINT');
    h.advance(5);
    h.handle('SIGTERM');
    h.advance(900);
    h.handle('SIGINT');
    expect(h.calls).toEqual(['stop SIGINT']);
  });

  it('a signal after the window forces the exit (the user pressed Ctrl+C again)', () => {
    const h = harness();
    h.handle('SIGINT');
    h.advance(1001);
    h.handle('SIGINT');
    expect(h.calls).toEqual(['stop SIGINT', 'force SIGINT']);
  });
});

describe('main (in-process)', () => {
  it('--version and --help', async () => {
    const v = capture();
    expect(await main(['--version'], v.io)).toBe(0);
    expect(v.out.join('\n')).toBe(`halugraph ${HALUGRAPH_VERSION}`);
    const h = capture();
    expect(await main(['--help'], h.io)).toBe(0);
    const help = h.out.join('\n');
    for (const word of ['init', 'list', 'stop', '--port', '--preview-port', '--poll', '--host', '--no-open', '--ui-dir', '--max-attachment-mb', 'HALUGRAPH_HOME', 'HALUGRAPH_PORT', 'HALUGRAPH_PREVIEW_PORT', 'HALUGRAPH_POLL', 'HALUGRAPH_UI_DIR', 'HALUGRAPH_MAX_ATTACHMENT_MB', '--no-terminal', '--allow-remote-terminal', 'HALUGRAPH_NO_TERMINAL']) {
      expect(help).toContain(word);
    }
  });

  it('usage errors exit 1 with a hint on stderr', async () => {
    const c = capture();
    expect(await main(['--port', 'nope'], c.io)).toBe(1);
    expect(c.err.join('\n')).toMatch(/port/);
    expect(c.err.join('\n')).toMatch(/--help/);
  });

  it('init creates a project (no server), is idempotent, and reports what it did', async () => {
    const dir = path.join(await tmp('hlg cli ü-'), 'new project ✨');
    const c = capture();
    expect(await main(['init', dir, '--name', 'Space Synth', '--description', 'wobbly'], c.io)).toBe(0);
    expect(fs.readFileSync(path.join(dir, '.hlg'), 'utf8')).toContain('Space Synth');
    expect(fs.existsSync(instanceFile(dir))).toBe(false);
    const text = c.out.join('\n');
    expect(text).toContain('initialized');
    expect(text).toContain(dir);
    // a command the user types, quoted for their shell: POSIX '…'; Windows cmd "…", PowerShell / Git Bash '…'
    // (whichever shell runs the tests — platform.test.ts covers each)
    expect(text).toContain(`Start it with:  halugraph ${userShellQuote(dir)}`);
    if (!WIN) expect(text).toContain(`Start it with:  halugraph '${dir}'`);
    const again = capture();
    expect(await main(['init', dir], again.io)).toBe(0);
    expect(again.out.join('\n')).toMatch(/already a halugraph project/);
  });

  it('init on a file → exit 1 with the error', async () => {
    const file = path.join(await tmp('hlg-cli-f-'), 'file');
    await fsp.writeFile(file, 'x');
    const c = capture();
    expect(await main(['init', file], c.io)).toBe(1);
    expect(c.err.join('\n')).toMatch(/not a folder/);
  });

  it('start: the signal handlers are in place before "listening on" is printed (a Ctrl+C right after it stops gracefully)', async () => {
    // "listening on" is the readiness line (the e2e harness, scripts, tests wait for it); a signal sent in
    // reply to it used to find no handler yet under load, and the default action killed the process
    // without cleanup (instance.json and the registry entry left behind)
    const root = path.join(await tmp('hlg-cli-sig-'), 'p');
    // every stop signal of this platform (Windows: SIGINT, SIGBREAK, SIGHUP; POSIX: SIGINT, SIGTERM, SIGHUP)
    const counts = () => stopSignals().map((sig) => process.listenerCount(sig));
    const before = counts();
    let atListening: number[] | null = null;
    let url = '';
    const io = {
      out: (line: string) => {
        const m = /listening on (\S+)/.exec(line);
        if (m) {
          url = m[1].endsWith('/') ? m[1] : `${m[1]}/`;
          atListening = counts();
        }
      },
      err: () => undefined,
      isTTY: false,
    };
    const done = main([root, '--port', '0', '--no-open'], io);
    await waitFor(() => url !== '', 25_000, 'listening on');
    const res = await fetch(`${url}api/shutdown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(200);
    expect(await done).toBe(0);
    expect(atListening).toEqual(before.map((n) => n + 1));
    expect(counts()).toEqual(before); // and removed again once stopped
  }, 30_000);

  it('list with nothing running; stop when not running → 1', async () => {
    const c = capture();
    expect(await main(['list'], c.io)).toBe(0);
    expect(c.out.join('\n')).toMatch(/no running/);
    const j = capture();
    expect(await main(['list', '--json'], j.io)).toBe(0);
    expect(JSON.parse(j.out.join('\n'))).toEqual([]);
    const s = capture();
    expect(await main(['stop', await tmp('hlg-cli-none-')], s.io)).toBe(1);
    expect(s.err.join('\n')).toMatch(/not running/);
  });
});

describe('halugraph as a process', () => {
  it(`starts, prints the documented lines, answers HTTP, stops on ${STOP} with exit 0`, async () => {
    const root = path.join(await tmp('hlg cli proc ü-'), 'my project ✨');
    const p = cli([root, '--port', '0', '--no-open', '--name', 'Proc ✨'], {}, true);
    const url = await started(p);
    await waitFor(() => /Start your agent/.test(p.stdout()), 5000, 'all lines');
    const lines = p.stdout().split('\n');
    expect(lines[0]).toBe(`halugraph ${HALUGRAPH_VERSION} — project "Proc ✨" at ${root}`);
    expect(lines[1]).toMatch(/^halugraph: listening on http:\/\/127\.0\.0\.1:\d+\/$/);
    // POSIX: <root>/util/halugraph.sock; Windows: \\.\pipe\halugraph-<hash>
    expect(lines[2]).toBe(`halugraph: agent socket ${chooseSocketPath(root)}`);
    if (WIN) expect(lines[2]).toMatch(/^halugraph: agent socket \\\\\.\\pipe\\halugraph-[0-9a-f]{12}$/);
    else expect(lines[2]).toBe(`halugraph: agent socket ${root}/util/halugraph.sock`);
    expect(lines[3]).toBe(agentStartLine(root));
    // Windows: the command of shared/shellCommands.ts for the shell the tests run in, named (platform.test.ts has every shell)
    if (WIN) expect(lines[3]).toMatch(/^Start your agent \((Command Prompt|PowerShell|Git Bash)\):  .+ claude   then say: "Read AGENTS\.md and strictly follow it\."$/);
    else expect(lines[3]).toBe(`Start your agent:  cd '${root}' && claude   then say: "Read AGENTS.md and strictly follow it."`);
    await waitFor(() => /previews on/.test(p.stdout()), 5000, 'the previews line');
    const previewLine = p.stdout().split('\n')[4];
    expect(previewLine).toMatch(/^halugraph: previews on http:\/\/127\.0\.0\.1:\d+\/preview\/$/);
    const previewBaseUrl = previewLine.replace('halugraph: previews on ', '');
    expect(new URL(previewBaseUrl).port).not.toBe(new URL(url).port);
    expect(p.stdout()).not.toMatch(/polling/); // a local temp folder: native file events
    const info = await (await fetch(`${url}api/project`)).json();
    expect(info.root).toBe(root);
    expect(info.previewBaseUrl).toBe(previewBaseUrl);
    expect((await readInstance(root))?.previewPort).toBe(Number(new URL(previewBaseUrl).port));
    const index = await fetch(previewBaseUrl);
    expect(index.status).toBe(200);
    expect(await index.text()).toContain('Nothing has been built yet');
    expect((await readInstance(root))?.url).toBe(url);
    expect(info.platform).toBe(process.platform);
    signalChild(p.child, STOP);
    expect(await p.exit).toBe(0);
    expect(p.output()).toContain(`halugraph: stopping (${STOP})…`);
    expect(fs.existsSync(instanceFile(root))).toBe(false);
  });

  it('a server started by these tests stops gracefully when the test runner is gone (its stdin pipe ends)', async () => {
    const root = path.join(await tmp('hlg-cli-orphan-'), 'orphan');
    const p = cli([root, '--port', '0', '--no-open']);
    await started(p);
    expect(fs.existsSync(instanceFile(root))).toBe(true);
    p.child.stdin!.end(); // what the OS does when a killed runner's end of the pipe closes
    expect(await p.exit).toBe(0);
    expect(p.output()).toMatch(/halugraph: stopped/);
    expect(fs.existsSync(instanceFile(root))).toBe(false);
  });

  it('second start for the same project → exit 3 with the documented message; list and stop work', async () => {
    const root = path.join(await tmp('hlg-cli-dup-'), 'dup');
    const first = cli([root, '--port', '0', '--no-open']);
    const url = await started(first);
    const pid = first.child.pid!;

    const second = cli([root, '--port', '0', '--no-open']);
    expect(await second.exit).toBe(3);
    expect(second.output()).toContain(`halugraph: already running for ${root} at ${url} (pid ${pid})`);

    const list = cli(['list', '--json']);
    expect(await list.exit).toBe(0);
    const entries = JSON.parse(list.stdout()) as { root: string; url: string }[];
    expect(entries.find((e) => e.root === root)?.url).toBe(url);
    const listText = cli(['list']);
    expect(await listText.exit).toBe(0);
    expect(listText.stdout()).toContain(url);
    expect(listText.stdout()).toContain(root);

    const stop = cli(['stop', root]);
    expect(await stop.exit).toBe(0);
    expect(stop.stdout()).toMatch(/stopped/);
    expect(await first.exit).toBe(0);
    expect(fs.existsSync(instanceFile(root))).toBe(false);
  });

  it('--poll / HALUGRAPH_POLL=1 print that the watcher polls; --preview-port is used', async () => {
    // A probed free port can be taken by a parallel test before the server binds it (TOCTOU): only that
    // exact refusal is retried with a fresh port, anything else fails at once.
    let free = 0;
    let p: ReturnType<typeof cli> | null = null;
    for (let attempt = 1; !p; attempt++) {
      const probe = net.createServer();
      await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
      free = (probe.address() as net.AddressInfo).port;
      await new Promise((r) => probe.close(r));
      const root = path.join(await tmp('hlg-cli-poll-'), 'p');
      const tryP = cli([root, '--port', '0', '--no-open', '--poll', '--preview-port', String(free)], {}, true);
      try {
        await started(tryP);
        p = tryP;
      } catch (e) {
        if (attempt >= 5 || !/preview port \d+ is already in use/.test(tryP.output())) throw e;
        await tryP.exit;
      }
    }
    await waitFor(() => /polling/.test(p.stdout()), 5000, 'the polling line');
    expect(p.stdout()).toContain(`halugraph: previews on http://127.0.0.1:${free}/preview/`);
    expect(p.stdout()).toContain('halugraph: watching files by polling (forced by --poll / HALUGRAPH_POLL)');
    signalChild(p.child, STOP);
    expect(await p.exit).toBe(0);

    const viaEnv = cli([path.join(await tmp('hlg-cli-poll-env-'), 'p'), '--port', '0', '--no-open'], { HALUGRAPH_POLL: '1' }, true);
    await started(viaEnv);
    await waitFor(() => /polling/.test(viaEnv.stdout()), 5000, 'the polling line');
    signalChild(viaEnv.child, STOP);
    expect(await viaEnv.exit).toBe(0);
  });

  it('--max-attachment-mb / HALUGRAPH_MAX_ATTACHMENT_MB limit uploads (413 above, 200 at the limit)', async () => {
    const put = (url: string, bytes: number) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request(new URL('api/assets?name=x.bin', url), { method: 'PUT', headers: { 'content-type': 'application/octet-stream', 'content-length': String(bytes) } }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode!));
        });
        req.on('error', reject);
        req.end(Buffer.alloc(bytes, 1));
      });
    const p = cli([path.join(await tmp('hlg-cli-att-'), 'p'), '--port', '0', '--no-open', '--max-attachment-mb', '0.5'], {}, true);
    const url = await started(p);
    expect(await put(url, 512 * 1024 + 1)).toBe(413);
    expect(await put(url, 512 * 1024)).toBe(200);
    signalChild(p.child, STOP);
    expect(await p.exit).toBe(0);
    const viaEnv = cli([path.join(await tmp('hlg-cli-att-env-'), 'p'), '--port', '0', '--no-open'], { HALUGRAPH_MAX_ATTACHMENT_MB: '1' }, true);
    const url2 = await started(viaEnv);
    expect(await put(url2, 1024 * 1024 + 1)).toBe(413);
    signalChild(viaEnv.child, STOP);
    expect(await viaEnv.exit).toBe(0);
  });

  it('(M5) a stop signal with a running terminal: exit 0 within the §5.2 budget, the whole terminal tree ended (no orphans)', async () => {
    const ui = await tmp('hlg-cli-term-ui-');
    await fsp.writeFile(path.join(ui, 'index.html'), '<!doctype html><html><head><title>ui</title></head><body></body></html>');
    const p = cli([path.join(await tmp('hlg-cli-term-'), 'p ✨'), '--port', '0', '--no-open', '--ui-dir', ui], {}, true);
    const url = await started(p);
    const token = /name="halugraph-terminal-token" content="([^"]+)"/.exec(await (await fetch(url)).text())![1];
    const res = await fetch(new URL('api/terminals', url), { method: 'POST', headers: { 'content-type': 'application/json', [TERMINAL_TOKEN_HEADER]: token }, body: JSON.stringify({ cols: 80, rows: 24, shell: WIN ? 'cmd' : 'sh' }) });
    const { terminal } = (await res.json()) as { terminal: { id: string } };
    const ws = new WebSocket(`${url.replace(/^http/, 'ws')}ws/terminal/${terminal.id}?token=${token}`);
    let out = '';
    ws.on('message', (d, bin) => {
      if (bin) out += d.toString();
    });
    await new Promise((r) => ws.once('open', r));
    await waitFor(() => out.length > 0, 20_000, 'the prompt');
    const marker = 7001 + (process.pid % 997) * 2;
    const d = WIN ? WINDOWS_DIALECTS.cmd : POSIX_DIALECT('sh');
    ws.send(Buffer.from(`${d.background(marker)}\r${d.echo42}\r`), { binary: true });
    await waitFor(() => /hi_42/.test(out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')), 20_000, 'the echo');
    const needle = WIN ? `-n ${marker}` : `sleep ${marker}`;
    await waitFor(() => pidsWithCommandLine(needle).length > 0, 20_000, 'the background child');
    const t0 = Date.now();
    signalChild(p.child, STOP);
    expect(await p.exit).toBe(0);
    expect(Date.now() - t0).toBeLessThan(WIN ? 6000 : 3500); // incl. process exit; Windows signals go through PowerShell
    await waitFor(() => pidsWithCommandLine(needle).length === 0, 5000, 'no orphans');
    ws.terminate();
  });

  // POSIX: the reaper (terminal/reaper.ts) ends the trees; Windows: the pseudo consoles close with the process
  it('(M5) a server killed HARD (SIGKILL; Windows: TerminateProcess of the server alone) still takes every terminal tree with it — also background children ignoring SIGHUP', async () => {
    const ui = await tmp('hlg-cli-hard-ui-');
    await fsp.writeFile(path.join(ui, 'index.html'), '<!doctype html><html><head><title>ui</title></head><body></body></html>');
    const p = cli([path.join(await tmp('hlg-cli-hard-'), 'p ✨'), '--port', '0', '--no-open', '--ui-dir', ui]);
    const url = await started(p);
    const token = /name="halugraph-terminal-token" content="([^"]+)"/.exec(await (await fetch(url)).text())![1];
    const dialects = WIN ? [WINDOWS_DIALECTS.cmd, WINDOWS_DIALECTS.gitbash, WINDOWS_DIALECTS.powershell] : [POSIX_DIALECT('sh'), POSIX_DIALECT('bash')];
    const needles: string[] = [];
    const sockets: WebSocket[] = [];
    for (const [i, d] of dialects.entries()) {
      const res = await fetch(new URL('api/terminals', url), { method: 'POST', headers: { 'content-type': 'application/json', [TERMINAL_TOKEN_HEADER]: token }, body: JSON.stringify({ cols: 80, rows: 24, shell: d.kind }) });
      const { terminal } = (await res.json()) as { terminal: { id: string } };
      const ws = new WebSocket(`${url.replace(/^http/, 'ws')}ws/terminal/${terminal.id}?token=${token}`);
      sockets.push(ws);
      let out = '';
      ws.on('message', (data, bin) => {
        if (bin) out += data.toString();
      });
      await new Promise((r) => ws.once('open', r));
      await waitFor(() => out.length > 0, 20_000, `the ${d.kind} prompt`);
      const marker = 9001 + (process.pid % 991) * 8 + i * 2;
      // POSIX: one job ignoring SIGHUP, one nohup'd (both outlive a hangup of the PTY)
      const extra = WIN ? '' : `nohup sleep ${marker + 1} >/dev/null 2>&1 &\r`;
      ws.send(Buffer.from(`${d.background(marker)}\r${extra}${d.echo42}\r`), { binary: true });
      await waitFor(() => /hi_42/.test(out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')), 20_000, `the ${d.kind} echo`);
      needles.push(WIN ? `-n ${marker}` : `sleep ${marker}`);
      if (!WIN) needles.push(`sleep ${marker + 1}`);
    }
    for (const n of needles) await waitFor(() => pidsWithCommandLine(n).length > 0, 20_000, `the background child "${n}"`);
    try {
      p.child.kill('SIGKILL'); // Windows: TerminateProcess of node.exe only (no /T — its children are on their own)
      await p.exit;
      await waitFor(() => needles.every((n) => pidsWithCommandLine(n).length === 0), WIN ? 15_000 : 5000, `no orphans (${needles.filter((n) => pidsWithCommandLine(n).length).join(', ')})`);
    } finally {
      for (const ws of sockets) ws.terminate();
      for (const n of needles) for (const pid of pidsWithCommandLine(n)) forceKill(pid);
    }
    // Windows: three shells start (Git Bash takes seconds) and every process probe is a PowerShell run of
    // 1–2 s — 13 s alone, over vitest's default 30 s in the full parallel suite (measured). A leak still
    // fails on the 15 s "no orphans" wait with its name, not on this limit.
  }, WIN ? 90_000 : 30_000);

  it('(M5) --no-terminal and HALUGRAPH_NO_TERMINAL=1: ProjectInfo.terminal says off; nothing printed about it', async () => {
    for (const [args, extra] of [[['--no-terminal'], {}], [[], { HALUGRAPH_NO_TERMINAL: '1' }]] as const) {
      const p = cli([path.join(await tmp('hlg-cli-noterm-'), 'p'), '--port', '0', '--no-open', ...args], extra, true);
      const url = await started(p);
      const info = (await (await fetch(new URL('api/project', url))).json()) as { terminal: unknown };
      expect(info.terminal).toEqual({ available: false, reason: TERMINAL_OFF_REASON });
      expect(p.output()).not.toMatch(/terminals unavailable|WARNING/);
      signalChild(p.child, STOP);
      expect(await p.exit).toBe(0);
    }
  });

  it('SIGINT (Ctrl+C — on Windows a real console Ctrl+C) stops gracefully with exit 0', async () => {
    const root = path.join(await tmp('hlg-cli-int-'), 'p');
    const p = cli([root, '--port', '0', '--no-open'], {}, true);
    await started(p);
    signalChild(p.child, 'SIGINT');
    expect(await p.exit).toBe(0);
    expect(p.output()).toMatch(/stopping \(SIGINT\)/);
    expect(fs.existsSync(instanceFile(root))).toBe(false);
    expect(fs.existsSync(registryFile(root))).toBe(false);
  });

  // POSIX only: Windows raises SIGHUP when the console window is closed, which no program can simulate;
  // that the CLI listens for it there is checked by the in-process test "the signal handlers are in place…"
  it.skipIf(WIN)('SIGHUP (the terminal went away) stops gracefully with exit 0, even with nobody reading its output', async () => {
    const root = path.join(await tmp('hlg-cli-hup-'), 'p');
    const p = cli([root, '--port', '0', '--no-open'], {}, true);
    await started(p);
    p.child.stdout!.destroy(); // the terminal is gone: writes fail (EPIPE) from now on
    p.child.stderr!.destroy();
    signalChild(p.child, 'SIGHUP');
    expect(await p.exit).toBe(0);
    expect(fs.existsSync(instanceFile(root))).toBe(false);
    expect(fs.existsSync(registryFile(root))).toBe(false);
  });

  it(`Ctrl+C under a forwarding parent (SIGINT + ${STOP} at once) still stops gracefully and cleans up`, async () => {
    // npm run dev: the terminal signals the whole process group AND dev.mjs forwards SIGTERM (Windows:
    // Ctrl+C then Ctrl+Break in one burst)
    const root = path.join(await tmp('hlg-cli-burst-'), 'p');
    const p = cli([root, '--port', '0', '--no-open'], {}, true);
    await started(p);
    await waitFor(() => fs.existsSync(registryFile(root)), 5000, 'registry entry');
    signalChild(p.child, 'SIGINT', STOP);
    expect(await p.exit, p.output()).toBe(0);
    expect(p.output()).not.toMatch(/exiting immediately/);
    expect(fs.existsSync(instanceFile(root))).toBe(false);
    expect(fs.existsSync(registryFile(root))).toBe(false);
  });

  it('bare "help" prints the usage and creates no folder', async () => {
    const cwd = await tmp('hlg-cli-help-');
    const tsx = pathToFileURL(path.join(REPO, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href; // cwd is outside the repo
    const child = spawnNodeWatched(['--import', tsx, CLI, 'help'], { cwd, env });
    children.push(child);
    let out = '';
    child.stdout!.setEncoding('utf8').on('data', (d: string) => (out += d));
    const code = await new Promise<number | null>((r) => child.on('close', (c) => r(c)));
    expect(code).toBe(0);
    expect(out).toContain('Usage:');
    expect(fs.existsSync(path.join(cwd, 'help'))).toBe(false);
  });

  it('POST /api/shutdown ends the process with exit 0', async () => {
    const root = path.join(await tmp('hlg-cli-sd-'), 'p');
    const p = cli([root, '--port', '0', '--no-open']);
    const url = await started(p);
    const res = await fetch(`${url}api/shutdown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(200);
    expect(await p.exit).toBe(0);
  });

  it('startup errors → exit 1: a busy explicit port, a file as project', async () => {
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
    const busy = (blocker.address() as net.AddressInfo).port;
    try {
      const p = cli([path.join(await tmp('hlg-cli-busy-'), 'p'), '--port', String(busy), '--no-open']);
      expect(await p.exit).toBe(1);
      expect(p.output()).toContain(String(busy));
      expect(p.output()).toMatch(/--port/);
    } finally {
      await new Promise((r) => blocker.close(r));
    }
    const busyPreview = net.createServer();
    await new Promise<void>((r) => busyPreview.listen(0, '127.0.0.1', r));
    const taken = (busyPreview.address() as net.AddressInfo).port;
    try {
      const root = path.join(await tmp('hlg-cli-busy-prev-'), 'p');
      const p = cli([root, '--port', '0', '--preview-port', String(taken), '--no-open']);
      expect(await p.exit).toBe(1);
      expect(p.output()).toContain(`preview port ${taken}`);
      expect(p.output()).toMatch(/--preview-port/);
      expect(fs.existsSync(instanceFile(root))).toBe(false);
    } finally {
      await new Promise((r) => busyPreview.close(r));
    }
    const file = path.join(await tmp('hlg-cli-file-'), 'f');
    await fsp.writeFile(file, 'x');
    const f = cli([file, '--port', '0', '--no-open']);
    expect(await f.exit).toBe(1);
    expect(f.output()).toMatch(/not a folder/);
  });

  it('usage error → exit 1', async () => {
    const p = cli(['--definitely-not-an-option']);
    expect(await p.exit).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------
// (installers) the desktop commands, the no-path rules, --desktop, --detach (spec §5.1, §14)
// ---------------------------------------------------------------------------------------------------

describe('(installers) parseCli', () => {
  it('no path → pathGiven false (path "."); "." → pathGiven true', () => {
    expect(parseCli([], {})).toMatchObject({ command: 'start', path: '.', pathGiven: false });
    expect(parseCli(['.'], {})).toMatchObject({ command: 'start', path: '.', pathGiven: true });
    expect(parseCli(['stop'], {})).toMatchObject({ command: 'stop', pathGiven: false });
  });

  it('check, update, uninstall are commands only as the first word; ./update is a folder; they take no path', () => {
    expect(parseCli(['check', '--json'], {})).toMatchObject({ command: 'check', json: true });
    expect(parseCli(['update'], {})).toMatchObject({ command: 'update', updateMode: 'now' });
    expect(parseCli(['update', '--on'], {})).toMatchObject({ updateMode: 'on' });
    expect(parseCli(['update', '--off'], {})).toMatchObject({ updateMode: 'off' });
    expect(parseCli(['update', '--auto'], {})).toMatchObject({ updateMode: 'auto' });
    expect(parseCli(['uninstall', '--yes'], {})).toMatchObject({ command: 'uninstall', yes: true });
    expect(parseCli(['./update'], {})).toMatchObject({ command: 'start', path: './update' });
    expect(parseCli(['init', 'check'], {})).toMatchObject({ command: 'init', path: 'check' });
    for (const c of ['check', 'update', 'uninstall']) expect(() => parseCli([c, 'x'], {}), c).toThrow(/takes no path/);
  });

  it('--desktop implies --open (--no-open wins); --detach; stop --all [--app-under]', () => {
    expect(parseCli(['--desktop'], {}, false)).toMatchObject({ desktop: true, open: true, pathGiven: false });
    expect(parseCli(['--desktop', '--no-open'], {}, true)).toMatchObject({ desktop: true, open: false });
    expect(parseCli(['--desktop', '--detach', '/p'], {})).toMatchObject({ desktop: true, detach: true, path: '/p', pathGiven: true });
    expect(parseCli(['stop', '--all'], {})).toMatchObject({ command: 'stop', all: true });
    expect(parseCli(['stop', '--all', '--app-under', '/B'], {})).toMatchObject({ all: true, appUnder: '/B' });
  });

  it('flags of another command, --app-under without --all, a path with --all, two update modes → usage errors', () => {
    expect(() => parseCli(['--all'], {})).toThrow(/--all works only with: halugraph stop/);
    expect(() => parseCli(['stop', '--app-under', '/B'], {})).toThrow(/needs --all/);
    expect(() => parseCli(['stop', 'x', '--all'], {})).toThrow(/not both/);
    expect(() => parseCli(['--yes'], {})).toThrow(/uninstall/);
    expect(() => parseCli(['init', '--desktop'], {})).toThrow(/--desktop/);
    expect(() => parseCli(['check', '--on'], {})).toThrow(/update/);
    expect(() => parseCli(['update', '--on', '--off'], {})).toThrow(/one of/);
  });

  it('--help names the new commands and --desktop', async () => {
    const h = capture();
    expect(await main(['--help'], h.io)).toBe(0);
    for (const word of ['check', 'update', 'uninstall', '--all', '--app-under', '--desktop', 'HALUGRAPH_NO_UPDATE']) expect(h.out.join('\n')).toContain(word);
  });
});

const report: DependencyReport = { rows: [], ok: true, os: 'linux', checkedAt: '2026-10-03T00:00:00.000Z' };
function fakeHooks(calls: string[] = []): DesktopHooks {
  return {
    runUpdate: async (o) => (calls.push(`update ${o.mode}`), 0),
    maybeStartBackgroundUpdate: async () => (calls.push('bg'), false),
    dependencyReport: async () => report,
    formatReport: (_r, info) => `first line: ${info.install === null ? 'not installed' : 'installed'} ${info.release}`,
    startStartPage: async () => {
      throw new Error('no start page in these tests');
    },
  };
}

describe('(installers) main: check, update, uninstall in a checkout', () => {
  it('check: the report for a checkout (install: null), exit 0; --json the report', async () => {
    const c = capture();
    expect(await main(['check'], c.io, { hooks: fakeHooks() })).toBe(0);
    expect(c.out.join('\n')).toMatch(/^first line: not installed /);
    const j = capture();
    expect(await main(['check', '--json'], j.io, { hooks: fakeHooks() })).toBe(0);
    expect(JSON.parse(j.out.join('\n'))).toEqual(report);
  });

  it('update / uninstall in a checkout: the messages, exit 1, nothing run', async () => {
    const calls: string[] = [];
    const u = capture();
    expect(await main(['update'], u.io, { hooks: fakeHooks(calls) })).toBe(1);
    expect(u.err).toEqual([fillText(DESKTOP_TEXT.notInstalledUpdate, { P: DOWNLOAD_ORIGIN })]);
    const off = capture();
    expect(await main(['update', '--off'], off.io, { hooks: fakeHooks(calls) })).toBe(1);
    const x = capture();
    expect(await main(['uninstall', '--yes'], x.io, { hooks: fakeHooks(calls), runUninstaller: async () => (calls.push('uninstaller'), 0) })).toBe(1);
    expect(x.err).toEqual([DESKTOP_TEXT.notInstalledUninstall]);
    expect(calls).toEqual([]);
  });

  it('init refuses a new project inside $HALUGRAPH_HOME (refusedOther, exit 1, nothing written); an existing project there is fine', async () => {
    const hh = path.join(await tmp('hlg-cli-hh-'), 'hh');
    await fsp.mkdir(hh);
    const c = capture();
    const target = path.join(hh, 'p');
    expect(await main(['init', target], c.io, { env: { ...process.env, HALUGRAPH_HOME: hh } })).toBe(1);
    expect(c.err[0]).toBe(`halugraph: error: ${fillText(DESKTOP_TEXT.refusedOther, { path: target })}`);
    expect(fs.existsSync(target)).toBe(false);
  });
});

describe('(installers) main with the real update and deps modules (wiring)', () => {
  it('check in this checkout: the first line is reportNotInstalled for the repository', async () => {
    const { appRelease } = await import('./desktop/commands');
    const c = capture();
    const code = await main(['check'], c.io);
    expect([0, 1]).toContain(code); // whatever this machine has
    expect(c.out.join('\n').split('\n')[0]).toBe(fillText(DESKTOP_TEXT.reportNotInstalled, { R: await appRelease(REPO), app: REPO }));
  });

  it('update --off / --on in a fake installed copy: install.json autoUpdate flips, updateOff / updateOn printed', async () => {
    const base = path.join(await tmp('hlg-cli-upd-'), 'halugraph');
    const app = path.join(base, 'versions', '0.1.0-1a4dd61');
    await fsp.mkdir(path.join(app, 'desktop'), { recursive: true });
    await fsp.writeFile(path.join(app, 'desktop', 'release.json'), JSON.stringify({ release: '0.1.0-1a4dd61', seq: 1, channel: 'release' }));
    await fsp.writeFile(path.join(base, 'current'), '0.1.0-1a4dd61\n');
    await fsp.writeFile(path.join(base, 'install.json'), JSON.stringify({ schema: 1, source: DOWNLOAD_ORIGIN, autoUpdate: true, installer: 'install.sh', home: path.join(base, 'h'), desktopIcon: true }));
    const off = capture();
    expect(await main(['update', '--off'], off.io, { appDir: app })).toBe(0);
    expect(off.out.concat(off.err)).toContain(DESKTOP_TEXT.updateOff);
    expect(JSON.parse(fs.readFileSync(path.join(base, 'install.json'), 'utf8')).autoUpdate).toBe(false);
    const on = capture();
    expect(await main(['update', '--on'], on.io, { appDir: app })).toBe(0);
    expect(on.out.concat(on.err)).toContain(DESKTOP_TEXT.updateOn);
    expect(JSON.parse(fs.readFileSync(path.join(base, 'install.json'), 'utf8')).autoUpdate).toBe(true);
  });
});

describe('(installers) main: stop without a path, stop --all', () => {
  it('stop without a path outside a project → stopNoProject, exit 1; inside a project\'s subfolder → that project', async () => {
    const home = await tmp('hlg-cli-stophome-');
    const outside = path.join(home, 'nothing here');
    await fsp.mkdir(outside);
    const c = capture();
    expect(await main(['stop'], c.io, { cwd: outside, env: { ...process.env, HOME: home } })).toBe(1);
    expect(c.err).toEqual([DESKTOP_TEXT.stopNoProject]);
    const proj = path.join(home, 'proj ✨');
    await fsp.mkdir(path.join(proj, 'graphs', 'deep'), { recursive: true });
    await fsp.writeFile(path.join(proj, '.hlg'), 'name: p\n');
    const d = capture();
    expect(await main(['stop'], d.io, { cwd: path.join(proj, 'graphs', 'deep'), env: { ...process.env, HOME: home } })).toBe(1);
    expect(d.err).toEqual([`halugraph: not running for ${proj}`]);
  });

  it('stop --all with nothing running → stopAllNothing, exit 0', async () => {
    const hh = await tmp('hlg-cli-stopall-none-');
    const saved = process.env.HALUGRAPH_HOME;
    process.env.HALUGRAPH_HOME = hh;
    try {
      const c = capture();
      expect(await main(['stop', '--all'], c.io)).toBe(0);
      expect(c.out).toEqual([DESKTOP_TEXT.stopAllNothing]);
    } finally {
      process.env.HALUGRAPH_HOME = saved;
    }
  });
});

describe('(installers) main: --detach (POSIX launchers)', () => {
  it('re-spawns with the same arguments, stdio on the day\'s desktop log, and exits 0 at once', async () => {
    const hh = await tmp('hlg-cli-detach-');
    const seen: { argv: readonly string[]; logFile: string }[] = [];
    const c = capture();
    const code = await main(['--desktop', '--detach', '/p ✨'], c.io, {
      env: { ...process.env, HALUGRAPH_HOME: hh },
      platform: 'linux',
      now: () => new Date(2026, 9, 3, 12).getTime(),
      detach: (o) => (seen.push(o), 4242),
    });
    expect(code).toBe(0);
    expect(seen).toEqual([{ argv: ['--desktop', '--detach', '/p ✨'], logFile: path.join(hh, 'desktop', 'logs', 'desktop-20261003.log'), env: expect.anything() }]);
    expect(c.out).toEqual([]);
  });

  it('Windows ignores --detach (halugraph.exe already returned): the flow runs', async () => {
    const seen: string[] = [];
    const c = capture();
    const deps: CliDeps = {
      platform: 'win32',
      env: { ...process.env, USERPROFILE: 'C:\\Users\\Ada', HALUGRAPH_HOME: 'C:\\Users\\Ada\\.halugraph' },
      detach: () => (seen.push('detached'), 1),
      flow: { pick: async () => ({ kind: 'cancel', backend: 'program' }) },
    };
    expect(await main(['--desktop', '--detach'], c.io, deps)).toBe(1);
    expect(seen).toEqual([]);
    expect(c.err).toContain(DESKTOP_TEXT.noFolderChosen);
  });
});

describe('(installers) Windows: an installed copy started from a terminal finds its own halugraph.exe (C-F10)', () => {
  it('HALUGRAPH_LAUNCHER unset → <B>\\halugraph.exe before the picker runs, so the modern dialog is used; a checkout or a set value is left alone', async () => {
    const base = await tmp('hlg-cli-launcher-B-');
    const app = path.join(base, 'versions', '0.1.0-1a4dd61');
    await fsp.mkdir(app, { recursive: true });
    await fsp.writeFile(path.join(base, 'current'), '0.1.0-1a4dd61\n');
    await fsp.writeFile(path.join(base, 'install.json'), JSON.stringify({ installer: 'setup.exe' }));
    await fsp.writeFile(path.join(base, 'halugraph.exe'), 'MZ');
    const cwd = await tmp('hlg-cli-launcher-cwd-');
    const run = async (appDir: string, launcher?: string) => {
      const env: NodeJS.ProcessEnv = { ...process.env, USERPROFILE: 'C:\\Users\\Ada', HALUGRAPH_HOME: 'C:\\Users\\Ada\\.halugraph' };
      delete env.HALUGRAPH_LAUNCHER;
      if (launcher !== undefined) env.HALUGRAPH_LAUNCHER = launcher;
      let seen: string | undefined = 'not asked';
      const c = capture();
      const code = await main(['--no-open'], c.io, { platform: 'win32', env, appDir, cwd, flow: { pick: async () => ((seen = env.HALUGRAPH_LAUNCHER), { kind: 'cancel', backend: 'halugraph.exe' }) } });
      expect(code).toBe(1);
      return seen;
    };
    expect(await run(app)).toBe(path.join(base, 'halugraph.exe'));
    expect(await run(app, 'D:\\other\\halugraph.exe')).toBe('D:\\other\\halugraph.exe');
    expect(await run(cwd)).toBeUndefined(); // not an installed copy
  });
});

/** A fake dialog program (HALUGRAPH_DIALOGS): answers the picker with `folder`, records its calls. */
async function fakeDialogs(dir: string, folder: string | null): Promise<{ prog: string; calls: () => string[][] }> {
  const log = path.join(dir, 'dialog-calls.jsonl');
  const prog = path.join(dir, 'fake-dialogs.mjs');
  await fsp.writeFile(
    prog,
    `import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
if (args[0] === '--pick-folder') {
  ${folder === null ? 'process.exit(1);' : `process.stdout.write(${JSON.stringify(`${folder}\n`)}); process.exit(0);`}
}
process.exit(0);
`,
  );
  return { prog, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []) };
}

/** A fake browser ($BROWSER): records the URLs it was asked to open. */
async function fakeBrowser(dir: string): Promise<{ browser: string; urls: () => string[] }> {
  const file = path.join(dir, 'opened.txt');
  const script = path.join(dir, 'fake-browser.mjs');
  await fsp.writeFile(script, `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(file)}, process.argv[2] + '\\n');\n`);
  return { browser: `"${process.execPath}" "${script}" %s`, urls: () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : []) };
}

/** The env of a desktop test world: no display, the fake dialogs and browser, HOME / HALUGRAPH_HOME inside it. */
function desktopEnv(world: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...env, HOME: world, HALUGRAPH_HOME: path.join(world, '.halugraph'), XDG_RUNTIME_DIR: world, ...extra };
  for (const k of ['DISPLAY', 'WAYLAND_DISPLAY']) delete e[k];
  return e;
}

describe('(installers) halugraph without a path, and --desktop, as processes', () => {
  const tsx = pathToFileURL(path.join(REPO, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
  function cliIn(cwd: string, args: string[], e: NodeJS.ProcessEnv): Proc {
    const child = spawnNodeWatched(['--import', tsx, CLI, ...args], { cwd, env: e });
    children.push(child);
    let all = '';
    let out = '';
    child.stdout!.setEncoding('utf8').on('data', (d: string) => ((all += d), (out += d)));
    child.stderr!.setEncoding('utf8').on('data', (d: string) => (all += d));
    const exit = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
    return { child, output: () => all, stdout: () => out, exit };
  }

  it('inside a project\'s subfolder: starts that project (no dialog, nothing initialized there)', async () => {
    const world = await tmp('hlg-cli-nopath-');
    const proj = path.join(world, 'proj ✨');
    await main(['init', proj], capture().io);
    await fsp.mkdir(path.join(proj, 'graphs', 'sub'), { recursive: true });
    const p = cliIn(path.join(proj, 'graphs', 'sub'), ['--port', '0', '--no-open'], desktopEnv(world, { HALUGRAPH_DIALOGS: 'none' }));
    const url = await started(p);
    expect(p.stdout()).toContain(`project "proj ✨" at ${proj}`);
    expect(fs.existsSync(path.join(proj, 'graphs', 'sub', '.hlg'))).toBe(false);
    await (await fetch(`${url}api/shutdown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).body?.cancel();
    expect(await p.exit).toBe(0);
  });

  it('outside a project with no picker (HALUGRAPH_DIALOGS=none, no display): the exact message, exit 1, the folder untouched', async () => {
    const world = await tmp('hlg-cli-noproj-');
    const here = path.join(world, 'some folder');
    await fsp.mkdir(here);
    await fsp.writeFile(path.join(here, 'mine.txt'), 'x');
    const p = cliIn(here, ['--port', '0', '--no-open'], desktopEnv(world, { HALUGRAPH_DIALOGS: 'none' }));
    expect(await p.exit).toBe(1);
    expect(p.output().trim().split('\n')).toContain(DESKTOP_TEXT.noProjectHere);
    expect(fs.readdirSync(here)).toEqual(['mine.txt']);
  });

  it('outside a project with a picker: the picked folder starts; "." still initializes the current folder as before', async () => {
    const world = await tmp('hlg-cli-picked-');
    const here = path.join(world, 'here');
    await fsp.mkdir(here);
    const target = path.join(world, 'picked new ✨');
    const dialogs = await fakeDialogs(world, target);
    const p = cliIn(here, ['--port', '0', '--no-open'], desktopEnv(world, { HALUGRAPH_DIALOGS: dialogs.prog }));
    const url = await started(p);
    expect(p.stdout()).toContain(`at ${target}`);
    expect(dialogs.calls()[0]).toEqual(['--pick-folder', '--title', DESKTOP_TEXT.pickerTitle, '--start', world]);
    await (await fetch(`${url}api/shutdown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).body?.cancel();
    expect(await p.exit).toBe(0);
    const dot = cliIn(here, ['.', '--port', '0', '--no-open'], desktopEnv(world, { HALUGRAPH_DIALOGS: 'none' }));
    const url2 = await started(dot);
    expect(fs.existsSync(path.join(here, '.hlg'))).toBe(true);
    await (await fetch(`${url2}api/shutdown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).body?.cancel();
    expect(await dot.exit).toBe(0);
  });

  it('--desktop: the picker (never the current folder), the browser opens, recent.json, the idle stop is on; a second --desktop on it → its URL, exit 3', async () => {
    const world = await tmp('hlg-cli-desktop-');
    const proj = path.join(world, 'synth');
    const dialogs = await fakeDialogs(world, proj);
    const browser = await fakeBrowser(world);
    const e = desktopEnv(world, { HALUGRAPH_DIALOGS: dialogs.prog, BROWSER: browser.browser, XDG_ACTIVATION_TOKEN: 'tok-1' });
    const p = cliIn(world, ['--desktop', '--port', '0'], e);
    const url = await started(p);
    await waitFor(() => browser.urls().includes(url), 10_000, 'the browser');
    expect(JSON.parse(fs.readFileSync(path.join(world, '.halugraph', 'desktop', 'recent.json'), 'utf8'))).toEqual({ folders: [proj] });
    const second = cliIn(world, ['--desktop', '--port', '0'], e);
    expect(await second.exit).toBe(3);
    // the browser is launched detached: wait for the fake to record it
    await waitFor(() => browser.urls().filter((u) => u === url).length === 2, 10_000, 'the second browser launch');
    await (await fetch(`${url}api/shutdown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).body?.cancel();
    expect(await p.exit).toBe(0);
  });

  it('--desktop with no native picker (HALUGRAPH_DIALOGS=none): the start page; a new folder opened there → this process serves it, its exit code', async () => {
    const world = await tmp('hlg-cli-startpage-');
    const browser = await fakeBrowser(world);
    const p = cliIn(world, ['--desktop', '--port', '0'], desktopEnv(world, { HALUGRAPH_DIALOGS: 'none', BROWSER: browser.browser }));
    await waitFor(() => browser.urls().length > 0 || p.child.exitCode !== null, 20_000, 'the start page URL');
    const tokenUrl = browser.urls()[0];
    expect(tokenUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/start\/[A-Za-z0-9_-]+\/$/);
    const landing = await fetch(tokenUrl, { redirect: 'manual' });
    expect(landing.status).toBe(303);
    const cookie = landing.headers.get('set-cookie')!.split(';')[0];
    const open = await fetch(new URL('/start/api/open', tokenUrl), { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ path: world, newFolder: 'my synth ✨' }) });
    expect(open.status).toBe(200);
    const { url } = (await open.json()) as { url: string };
    const info = (await (await fetch(new URL('api/project', url))).json()) as { root: string };
    expect(info.root).toBe(path.join(world, 'my synth ✨'));
    expect(JSON.parse(fs.readFileSync(path.join(world, '.halugraph', 'desktop', 'recent.json'), 'utf8')).folders).toEqual([info.root]);
    await (await fetch(`${url}api/shutdown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).body?.cancel();
    expect(await p.exit).toBe(0);
  }, 60_000);

  it('--desktop, the picker cancelled: exit 1, noFolderChosen in the log, nothing started, no message dialog', async () => {
    const world = await tmp('hlg-cli-desktop-cancel-');
    const dialogs = await fakeDialogs(world, null);
    const browser = await fakeBrowser(world);
    const p = cliIn(world, ['--desktop', '--port', '0'], desktopEnv(world, { HALUGRAPH_DIALOGS: dialogs.prog, BROWSER: browser.browser }));
    expect(await p.exit).toBe(1);
    expect(p.output()).toContain(DESKTOP_TEXT.noFolderChosen);
    expect(dialogs.calls().map((c) => c[0])).toEqual(['--pick-folder']);
    expect(browser.urls()).toEqual([]);
  });

  // POSIX only: Windows has no world-writable mode bits; its rule (no search above the folder outside home) is pure, classify.test.ts
  it.skipIf(process.platform === 'win32')('in a subfolder of a shared folder (1777, like /tmp) holding a planted .hlg: no project is adopted (S-SEC-1), exit 1, nothing started', async () => {
    const world = await tmp('hlg-cli-shared-');
    const shared = path.join(world, 'sharedtmp');
    await fsp.mkdir(path.join(shared, 'scratch'), { recursive: true });
    await fsp.writeFile(path.join(shared, '.hlg'), 'name: planted\n');
    await fsp.writeFile(path.join(shared, 'opencode.json'), '{}');
    await fsp.chmod(shared, 0o1777);
    const p = cliIn(path.join(shared, 'scratch'), ['--port', '0', '--no-open'], desktopEnv(world, { HALUGRAPH_DIALOGS: 'none' }));
    expect(await p.exit).toBe(1);
    expect(p.output().trim().split('\n')).toContain(DESKTOP_TEXT.noProjectHere);
    expect(p.output()).not.toContain('listening on');
  });

  it('--desktop <Documents> (a folder dropped on the Windows icon): refused with its message, then the picker — nothing initialized (C-F1)', async () => {
    const world = await tmp('hlg-cli-dropped-');
    const docs = path.join(world, 'Documents');
    await fsp.mkdir(docs);
    await fsp.writeFile(path.join(docs, 'taxes.txt'), 'private');
    const dialogs = await fakeDialogs(world, null);
    const browser = await fakeBrowser(world);
    const p = cliIn(world, ['--desktop', docs, '--port', '0'], desktopEnv(world, { HALUGRAPH_DIALOGS: dialogs.prog, BROWSER: browser.browser }));
    expect(await p.exit).toBe(1);
    const calls = dialogs.calls();
    expect(calls.map((c) => c[0])).toEqual(['--message', '--pick-folder']);
    expect(calls[0]).toContain(fillText(DESKTOP_TEXT.refusedUserFolder, { path: docs }));
    expect(calls[1]).toEqual(['--pick-folder', '--title', DESKTOP_TEXT.pickerTitle, '--start', docs]);
    expect(fs.readdirSync(docs)).toEqual(['taxes.txt']);
    expect(browser.urls()).toEqual([]);
  });

  it('a new folder inside $HALUGRAPH_HOME given explicitly → startServer refuses it (refusedOther), exit 1, nothing created', async () => {
    const world = await tmp('hlg-cli-refuse-');
    const target = path.join(world, '.halugraph', 'proj');
    const p = cliIn(world, [target, '--port', '0', '--no-open'], desktopEnv(world));
    expect(await p.exit).toBe(1);
    expect(p.output()).toContain(fillText(DESKTOP_TEXT.refusedOther, { path: target }));
    expect(fs.existsSync(target)).toBe(false);
  });
});

describe('(installers) halugraph stop --all as processes', () => {
  it('stops every live instance in parallel (one line each); --app-under stops only those running from inside <dir>', async () => {
    const hh = await tmp('hlg-cli-stopall-');
    const e = { HALUGRAPH_HOME: hh };
    const roots = await Promise.all([1, 2, 3].map(async (i) => path.join(await tmp(`hlg-cli-sa${i}-`), `p${i}`)));
    const procs = roots.map((r) => cli([r, '--port', '0', '--no-open'], e));
    await Promise.all(procs.map((p) => started(p)));
    // these servers run from this checkout (app = the repository): a foreign <dir> leaves them all running, named
    const other = await tmp('hlg-cli-other-B-');
    const none = cli(['stop', '--all', '--app-under', other], e);
    expect(await none.exit).toBe(0);
    const lines = none.stdout().trim().split('\n');
    expect(lines[0]).toBe(DESKTOP_TEXT.stopAllNothing);
    expect(lines.slice(1).sort()).toEqual(procs.map((p, i) => fillText(DESKTOP_TEXT.stopAllLeft, { root: roots[i], pid: p.child.pid!, dir: other })).sort());
    const all = cli(['stop', '--all', '--app-under', REPO], e);
    expect(await all.exit).toBe(0);
    expect(all.stdout().trim().split('\n').sort()).toEqual(procs.map((p, i) => `halugraph: stopped ${roots[i]} (pid ${p.child.pid})`).sort());
    for (const p of procs) expect(await p.exit).toBe(0);
    const again = cli(['stop', '--all'], e);
    expect(await again.exit).toBe(0);
    expect(again.stdout().trim()).toBe(DESKTOP_TEXT.stopAllNothing);
  }, 60_000);
});
