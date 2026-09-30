#!/usr/bin/env node
/**
 * Run a command on REAL Windows from WSL (M4, spec §10 "Verification").
 *
 *   node scripts/win-test.mjs [--key K] [--shell cmd|bash] [--no-sync] [--playwright] -- <command…>
 *
 * 1. Syncs the working tree (tracked + untracked, honouring .gitignore; never .git, wip/, node_modules)
 *    to a Windows-side checkout %USERPROFILE%\vibegraph-win[-K] with rsync --delete. The Windows
 *    checkout's own node_modules survives (excluded paths are never deleted).
 * 2. Runs `npm ci` there with the WINDOWS Node when package-lock.json changed since the last run
 *    (stamp file .win-test-lock.sha256) or node_modules is missing. `--playwright` also makes sure
 *    Chromium is installed for Windows Playwright (once per checkout).
 * 3. Runs the command in cmd.exe (default) or Git Bash (`--shell bash`, what Claude Code uses on
 *    Windows), streams its output and exits with its exit code.
 *
 * Use a distinct --key per engineer / parallel run so checkouts never clash. Examples:
 *   node scripts/win-test.mjs --key server -- npx vitest run --project node src/server
 *   node scripts/win-test.mjs --key client -- python -m unittest discover -s client/tests -p "test_*.py"
 *   node scripts/win-test.mjs --key tpl --shell bash -- 'templates/project/tools/cmd/vibegraph-client --help'
 *
 * Only works inside WSL with Windows interop (cmd.exe reachable under /mnt/c).
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CMD_EXE = '/mnt/c/Windows/System32/cmd.exe';
export const GIT_BASH = '/mnt/c/Program Files/Git/bin/bash.exe';

/** Parse argv (after `node script`). Everything after `--` is the command. */
export function parseArgs(argv) {
  const opts = { key: '', shell: 'cmd', sync: true, playwright: false, command: '' };
  const dash = argv.indexOf('--');
  const flags = dash === -1 ? argv : argv.slice(0, dash);
  const cmd = dash === -1 ? [] : argv.slice(dash + 1);
  for (let i = 0; i < flags.length; i++) {
    const a = flags[i];
    if (a === '--key') opts.key = flags[++i] ?? '';
    else if (a === '--shell') opts.shell = flags[++i] ?? '';
    else if (a === '--no-sync') opts.sync = false;
    else if (a === '--playwright') opts.playwright = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else throw new Error(`unknown option ${a}`);
  }
  if (!['cmd', 'bash'].includes(opts.shell)) throw new Error(`--shell must be cmd or bash, got "${opts.shell}"`);
  if (opts.key && !/^[A-Za-z0-9_-]{1,40}$/.test(opts.key)) throw new Error(`--key must match [A-Za-z0-9_-]{1,40}, got "${opts.key}"`);
  opts.command = cmd.length === 1 ? cmd[0] : cmd.map((a) => quoteArg(opts.shell, a)).join(' ');
  return opts;
}

/**
 * Quote one argument for the target shell (several words after `--`; a single word after `--` is used
 * verbatim as a command line). cmd: "…" with inner quotes doubled — keeps cmd's quote parity, so & | < >
 * stay literal, and the MSVC runtime (node, python) reads "" as one ". bash: '…'.
 */
export function quoteArg(shell, a) {
  if (shell === 'bash') return /^[A-Za-z0-9_./:=@%+,-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`;
  return /^[A-Za-z0-9_./:=@%+,\\-]+$/.test(a) ? a : `"${a.replace(/"/g, '""')}"`;
}

/** Folder name of the Windows checkout for a key. */
export function checkoutName(key) {
  return key ? `vibegraph-win-${key}` : 'vibegraph-win';
}

/** "C:\Users\me\x" → "/c/Users/me/x" (Git Bash path). */
export function gitBashPath(winPath) {
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(winPath);
  if (!m) throw new Error(`not a drive path: ${winPath}`);
  return `/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`;
}

/**
 * A script file that runs `command` in the checkout, plus the argv that executes it. Arguments passed
 * from WSL to Windows programs get re-quoted by the interop layer in a way cmd.exe does not understand, so
 * the command travels in a file instead: `.win-test-run.cmd` (CRLF, cd to its own folder, exit code kept)
 * or `.win-test-run.sh` for Git Bash.
 */
export function commandScript(shell, winDir, command) {
  if (shell === 'bash') {
    const file = '.win-test-run.sh';
    const body = `cd "$(dirname "$0")" || exit 1\n${command}\n`;
    return { file, body, argv: [GIT_BASH, ['-l', `${gitBashPath(winDir)}/${file}`]] };
  }
  const file = '.win-test-run.cmd';
  const body = ['@echo off', 'cd /d "%~dp0"', command, 'exit /b %ERRORLEVEL%', ''].join('\r\n');
  return { file, body, argv: [CMD_EXE, ['/d', '/c', `${winDir}\\${file}`]] };
}

function windowsProfile() {
  const r = spawnSync(CMD_EXE, ['/d', '/c', 'echo %USERPROFILE%'], { cwd: '/mnt/c', encoding: 'utf8' });
  const v = (r.stdout ?? '').trim();
  if (r.status !== 0 || !/^[A-Za-z]:\\/.test(v)) throw new Error(`cannot read %USERPROFILE% through WSL interop (${r.stderr?.trim() || v || r.error?.message})`);
  return v;
}

function wslPath(winPath) {
  return spawnSync('wslpath', ['-u', winPath], { encoding: 'utf8' }).stdout.trim();
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: 'inherit', cwd: '/mnt/c', ...opts });
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    child.on('error', (e) => {
      console.error(`win-test: ${e.message}`);
      resolve(1);
    });
  });
}

/** Write the command script into the checkout (WSL path `dir`) and run it. */
function runIn(dir, shell, winDir, command) {
  const { file, body, argv } = commandScript(shell, winDir, command);
  fs.writeFileSync(path.join(dir, file), body);
  return run(argv[0], argv[1]);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.command) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]);
    process.exit(opts.help ? 0 : 2);
  }
  if (!fs.existsSync(CMD_EXE)) throw new Error('cmd.exe not found: run this inside WSL with Windows interop');
  const winDir = `${windowsProfile()}\\${checkoutName(opts.key)}`;
  const dir = wslPath(winDir);
  fs.mkdirSync(dir, { recursive: true });

  if (opts.sync) {
    const r = spawnSync('rsync', ['-a', '--delete', '--exclude=.git', '--exclude=/wip/', '--exclude=node_modules', '--exclude=/test-results/', '--exclude=.win-test-*', '--filter=:- .gitignore', `${REPO}/`, `${dir}/`], { stdio: 'inherit' });
    if (r.status !== 0) throw new Error('rsync failed');
  }

  const lockSha = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'package-lock.json'))).digest('hex');
  const stamp = path.join(dir, '.win-test-lock.sha256');
  const stamped = fs.existsSync(stamp) ? fs.readFileSync(stamp, 'utf8').trim() : '';
  if (stamped !== lockSha || !fs.existsSync(path.join(dir, 'node_modules'))) {
    console.error(`win-test: npm ci in ${winDir} (Windows Node)`);
    if ((await runIn(dir, 'cmd', winDir, 'npm ci --no-audit --no-fund')) !== 0) process.exit(1);
    fs.writeFileSync(stamp, lockSha);
  }
  const pwStamp = path.join(dir, '.win-test-playwright');
  if (opts.playwright && !fs.existsSync(pwStamp)) {
    if ((await runIn(dir, 'cmd', winDir, 'npx playwright install chromium')) !== 0) process.exit(1);
    fs.writeFileSync(pwStamp, new Date().toISOString());
  }

  console.error(`win-test: [${opts.shell}] ${winDir}> ${opts.command}`);
  process.exit(await runIn(dir, opts.shell, winDir, opts.command));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`win-test: ${e.message}`);
    process.exit(1);
  });
}
