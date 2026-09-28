#!/usr/bin/env node
// Development mode (npm run dev): the vibegraph server from source (tsx, no build needed) on a
// project folder + the Vite dev server (HMR) proxying /api, /preview and /ws to it.
//
//   node scripts/dev.mjs [project] [--port <server port>] [--ui-port <vite port>]
//
// project defaults to ./.dev-project (initialized on first run; keep it out of git). Open the URL
// Vite prints (http://localhost:5173/ by default). Ctrl+C stops both.
import { spawn } from 'node:child_process';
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

const children = new Set();
let exiting = false;

function stopAll(code) {
  if (exiting) return;
  exiting = true;
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  const force = setTimeout(() => {
    for (const child of children) child.kill('SIGKILL');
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
    const vite = spawn(process.execPath, [join(REPO, 'node_modules', 'vite', 'bin', 'vite.js'), '--port', uiPort, '--strictPort'], {
      cwd: REPO,
      env: { ...process.env, VIBEGRAPH_BACKEND: backend },
      stdio: 'inherit',
    });
    track(vite, 'vite');
    console.log(`dev: UI with hot reload on http://localhost:${uiPort}/ → server ${backend}/`);
  }
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stopAll(0));
