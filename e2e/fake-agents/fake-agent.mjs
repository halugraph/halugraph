/**
 * A fake agent CLI for tests (spec §11 "Tests"): stands in for `claude` / `codex` / *(OpenCode)* `opencode` on the
 * server's PATH, so the launcher can be tested without a real agent, an account or a model. The wrappers next to
 * this file (`claude`, `codex`, `opencode` — sh; `claude.cmd`, `codex.cmd`, `opencode.cmd` — Windows) run it as
 * `node fake-agent.mjs <agent> …`.
 *
 *  - `--version` prints what the real CLI prints: `$HLG_FAKE_CLAUDE_VERSION` (default "2.1.285 (Claude
 *    Code)") / `$HLG_FAKE_CODEX_VERSION` (default "codex-cli 0.159.2"; "0.1.2504251709" = the obsolete CLI) /
 *    *(OpenCode)* `$HLG_FAKE_OPENCODE_VERSION` (default "1.18.34"; also `-v`), each printed verbatim — "0.0.55" is
 *    the archived Go `opencode`, "opencode-ai's postinstall script was not run" a broken npm install.
 *  - Anything else is a launch: it prints `fake <agent>: started with: <args>` in the terminal, appends
 *    `{agent, args, cwd}` as one JSON line to `$HLG_FAKE_AGENT_LOG` (when set), then acts as a minimal agent
 *    through the project's REAL python client (run from the current folder, the project root):
 *    `hello --name "Fake Claude Code"` (or "Fake Codex", "Fake OpenCode"), then a `wait` loop. A `message` event
 *    is answered with `notify "fake <agent> got: <text>"`; a `shutdown` event or exit code 3 (halugraph stopped)
 *    ends it. The Agent panel therefore shows it connected.
 *  - *(OpenCode)* `opencode` keeps the real argument contract (OpenCode 1.18.34, measured), parsed like its yargs:
 *    `--prompt <text>` (or `--prompt=<text>`) is the first message, other flags may come before it; the first
 *    leftover positional is THE FOLDER TO OPEN — one that is not an existing folder (a prompt passed bare) prints
 *    `Error: Failed to change directory to <cwd>/<arg>`, exits 0 like the real one and is logged with
 *    `refused: true`, so a launch line that passes the prompt bare fails the test that drives it. Without
 *    `--prompt` (the launcher's line while no model is set up) it says it waits, reads one line from its input
 *    (the prompt the artist types; printed as `fake opencode: prompt typed: <line>`), then says hello.
 *
 * Plain JavaScript, no imports from the repo (it runs inside the terminal session's shell).
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const NAMES = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode' };
const VERSIONS = { claude: '2.1.285 (Claude Code)', codex: 'codex-cli 0.159.2', opencode: '1.18.34' };
/** *(OpenCode)* The TUI options of `opencode [project]` that take a value (1.18.34 `--help`); the rest are switches. */
const OPENCODE_VALUE_FLAGS = new Set(['--prompt', '--model', '-m', '--session', '-s', '--agent', '--port', '--hostname', '--log-level', '--cors', '--mdns-domain', '--variant']);

const [agent, ...args] = process.argv.slice(2);
if (!Object.hasOwn(NAMES, agent ?? '')) {
  console.error(`fake-agent: unknown agent "${agent}"`);
  process.exit(2);
}
if (args[0] === '--version' || (agent === 'opencode' && args[0] === '-v')) {
  console.log(process.env[`HLG_FAKE_${agent.toUpperCase()}_VERSION`] || VERSIONS[agent]);
  process.exit(0);
}

function logLaunch(extra = {}) {
  if (process.env.HLG_FAKE_AGENT_LOG) appendFileSync(process.env.HLG_FAKE_AGENT_LOG, JSON.stringify({ agent, args, cwd: process.cwd(), ...extra }) + '\n');
}

/** *(OpenCode)* `opencode`'s command line, parsed like its yargs: `{ prompt, folder }` (undefined when absent). */
function parseOpenCode(argv) {
  let prompt;
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (a.startsWith('-') && a !== '-') {
      const value = eq > 0 ? a.slice(eq + 1) : OPENCODE_VALUE_FLAGS.has(flag) ? (argv[++i] ?? '') : undefined;
      if (flag === '--prompt') prompt = value;
      continue;
    }
    positionals.push(a);
  }
  return { prompt, folder: positionals[0] };
}

/** *(OpenCode)* One line the artist types into the tab (or a pipe gives); null: the input ended first. */
function readTypedLine() {
  return new Promise((done) => {
    const rl = createInterface({ input: process.stdin, terminal: false });
    let got = null;
    rl.once('line', (text) => {
      got = text;
      rl.close();
    });
    rl.once('close', () => {
      process.stdin.pause();
      done(got);
    });
  });
}

let typedPrompt = false;
if (agent === 'opencode') {
  const { prompt, folder } = parseOpenCode(args);
  if (folder !== undefined) {
    const dir = resolve(process.cwd(), folder);
    let isDir = false;
    try {
      isDir = statSync(dir).isDirectory();
    } catch {
      // missing
    }
    if (!isDir) {
      // what OpenCode 1.18.34 prints for `opencode "Read AGENTS.md and strictly follow it."` — and it exits 0
      logLaunch({ refused: true });
      // (exit once written: a Windows console stream is asynchronous)
      await new Promise((done) => process.stderr.write(`Error: Failed to change directory to ${dir}\n`, done));
      process.exit(0);
    }
    process.chdir(dir);
  }
  typedPrompt = prompt === undefined;
}

console.log(`fake ${agent}: started with: ${args.join(' ')}`);
logLaunch();

if (typedPrompt) {
  // *(OpenCode)* started without a first prompt (no model set up): the artist types it into the tab
  console.log(`fake ${agent}: no first prompt — type it and press Enter`);
  const line = await readTypedLine();
  if (line === null) {
    console.log(`fake ${agent}: the input ended before a prompt was typed`);
    process.exit(1);
  }
  console.log(`fake ${agent}: prompt typed: ${line.trim()}`);
}

/** Run the project's client; returns {code, json}. */
function client(...argv) {
  const win = process.platform === 'win32';
  const r = win
    ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${join('tools', 'cmd', 'halugraph-client.cmd')} ${argv.map((a) => `"${a}"`).join(' ')}"`], {
        encoding: 'utf8',
        windowsVerbatimArguments: true,
        windowsHide: true,
      })
    : spawnSync(join('tools', 'cmd', 'halugraph-client'), argv, { encoding: 'utf8' });
  let json = null;
  try {
    json = JSON.parse(r.status === 0 ? r.stdout : r.stderr);
  } catch {
    // not JSON
  }
  // (no client here — a launch outside a project — is a spawn error: no stderr, a message)
  return { code: r.status, json, stderr: r.stderr ?? r.error?.message ?? '' };
}

const hello = client('hello', '--name', `Fake ${NAMES[agent]}`);
if (hello.code !== 0) {
  console.log(`fake ${agent}: hello failed (${hello.code}): ${hello.stderr.trim()}`);
  process.exit(1);
}
console.log(`fake ${agent}: connected to ${hello.json?.project?.hlg?.name ?? 'halugraph'}`);
client('status', 'agent', 'Ready', '--state', 'idle');

for (let failures = 0; failures < 20; ) {
  const r = client('wait', '--timeout', '20');
  if (r.code === 3) {
    console.log(`fake ${agent}: halugraph stopped`);
    process.exit(0);
  }
  if (r.code !== 0) {
    failures++;
    continue;
  }
  failures = 0;
  const event = r.json ?? {};
  if (event.type === 'shutdown') {
    console.log(`fake ${agent}: shutdown`);
    process.exit(0);
  }
  if (event.type === 'message') {
    console.log(`fake ${agent}: message: ${event.text}`);
    client('notify', `fake ${agent} got: ${event.text}`, '--level', 'success');
  }
}
console.log(`fake ${agent}: giving up after repeated failures`);
process.exit(1);
