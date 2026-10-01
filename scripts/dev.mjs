#!/usr/bin/env node
// Development mode (npm run dev): the vibegraph server from source (tsx, no build needed) on a
// project folder + the Vite dev server (HMR) proxying /api, /preview and /ws to it.
//
//   node scripts/dev.mjs [project] [--port <server port>] [--ui-port <vite port>]
//
// project defaults to ./.dev-project (initialized on first run; keep it out of git). Open the URL
// Vite prints (http://localhost:5173/ by default). Ctrl+C stops both. Terminals work there too: Vite's
// index.html gets the server's terminal token (scripts/viteTerminalToken.mjs, wired in vite.config.ts).
//
// Stopping: POSIX → SIGTERM to each child (a terminal's Ctrl+C also reaches them directly; the server
// ignores the doubled signal). Windows → there is no SIGTERM (child.kill() would TerminateProcess the
// server without cleanup): the server gets POST /api/shutdown (Ctrl+C in the console reaches it
// directly anyway), Vite is terminated; anything still running after 4 s is ended with
// `taskkill /T /F` (the whole tree).
import { spawn, spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: 'string' },
    'ui-port': { type: 'string', default: '5173' },
  },
});
const project = resolve(positionals[0] ?? join(REPO, '.dev-project'));
const uiPort = values['ui-port'];

const WIN = process.platform === 'win32';
const children = new Set();
let exiting = false;
/** The server's URL once it printed "listening on" (Windows stops it with POST /api/shutdown). */
let backendUrl = null;

const running = (child) => child.exitCode === null && child.signalCode === null;

function stopChild(child) {
  if (!running(child)) return;
  if (!WIN) return void child.kill('SIGTERM');
  if (child === server && backendUrl) {
    fetch(`${backendUrl}/api/shutdown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => undefined);
  } else if (child !== server) {
    child.kill(); // Vite: nothing to clean up
  }
}

function forceChild(child) {
  if (!running(child)) return;
  if (WIN) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else child.kill('SIGKILL');
}

function stopAll(code) {
  if (exiting) return;
  exiting = true;
  for (const child of children) stopChild(child);
  const force = setTimeout(() => {
    for (const child of children) forceChild(child);
    process.exit(code);
  }, 4000);
  force.unref();
  Promise.all([...children].map((c) => new Promise((r) => (c.exitCode !== null || c.signalCode !== null ? r() : c.once('exit', r))))).then(() => process.exit(code));
}

function track(child, name) {
  children.add(child);
  child.on('exit', (code, signal) => {
    if (!exiting) console.error(`dev: ${name} exited (${signal ?? code}) — stopping`);
    stopAll(code ?? 1);
  });
  return child;
}

const serverArgs = ['--import', 'tsx', join(REPO, 'src', 'server', 'cli.ts'), project, '--no-open', '--allow-origin', `http://localhost:${uiPort}`, '--allow-origin', `http://127.0.0.1:${uiPort}`];
if (values.port) serverArgs.push('--port', values.port);
const server = track(spawn(process.execPath, serverArgs, { cwd: REPO, stdio: ['ignore', 'pipe', 'inherit'] }), 'server');

let buffer = '';
let viteStarted = false;
server.stdout.setEncoding('utf8').on('data', (chunk) => {
  process.stdout.write(chunk);
  buffer += chunk;
  const match = /listening on (http:\/\/\S+?)\/?\s/.exec(buffer);
  if (match && !viteStarted) {
    viteStarted = true;
    const backend = match[1];
    backendUrl = backend;
    const vite = spawn(process.execPath, [join(REPO, 'node_modules', 'vite', 'bin', 'vite.js'), '--port', uiPort, '--strictPort'], {
      cwd: REPO,
      env: { ...process.env, VIBEGRAPH_BACKEND: backend },
      // a terminal's stdin is shared (Vite's keyboard shortcuts); a pipe is not: on Windows a second
      // process opening a pipe that another one is reading hangs at startup (Node queries the handle)
      stdio: [process.stdin.isTTY ? 'inherit' : 'ignore', 'inherit', 'inherit'],
    });
    track(vite, 'vite');
    console.log(`dev: UI with hot reload on http://localhost:${uiPort}/ → server ${backend}/`);
  }
});

// Windows: Ctrl+C, Ctrl+Break, console window closed (SIGTERM never arrives there)
for (const signal of WIN ? ['SIGINT', 'SIGBREAK', 'SIGHUP'] : ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stopAll(0));
