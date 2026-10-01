/**
 * A fake agent CLI for tests (spec §11 "Tests"): stands in for `claude` / `codex` on the server's PATH, so
 * the launcher can be tested without a real agent, an account or a model. The wrappers next to this file
 * (`claude`, `codex` — sh; `claude.cmd`, `codex.cmd` — Windows) run it as `node fake-agent.mjs <agent> …`.
 *
 *  - `--version` prints what the real CLI prints: `$HLG_FAKE_CLAUDE_VERSION` (default "2.1.285 (Claude
 *    Code)") / `$HLG_FAKE_CODEX_VERSION` (default "codex-cli 0.159.2"; "0.1.2504251709" = the obsolete CLI).
 *  - Anything else is a launch: it prints `fake <agent>: started with: <args>` in the terminal, appends
 *    `{agent, args, cwd}` as one JSON line to `$HLG_FAKE_AGENT_LOG` (when set), then acts as a minimal agent
 *    through the project's REAL python client (run from the current folder, the project root):
 *    `hello --name "Fake Claude Code"` (or "Fake Codex"), then a `wait` loop. A `message` event is answered
 *    with `notify "fake <agent> got: <text>"`; a `shutdown` event or exit code 3 (halugraph stopped) ends
 *    it. The Agent panel therefore shows it connected.
 *
 * Plain JavaScript, no imports from the repo (it runs inside the terminal session's shell).
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

const NAMES = { claude: 'Claude Code', codex: 'Codex' };
const VERSIONS = { claude: '2.1.285 (Claude Code)', codex: 'codex-cli 0.159.2' };

const [agent, ...args] = process.argv.slice(2);
if (!(agent in NAMES)) {
  console.error(`fake-agent: unknown agent "${agent}"`);
  process.exit(2);
}
if (args[0] === '--version') {
  console.log(process.env[`HLG_FAKE_${agent.toUpperCase()}_VERSION`] || VERSIONS[agent]);
  process.exit(0);
}

console.log(`fake ${agent}: started with: ${args.join(' ')}`);
if (process.env.HLG_FAKE_AGENT_LOG) appendFileSync(process.env.HLG_FAKE_AGENT_LOG, JSON.stringify({ agent, args, cwd: process.cwd() }) + '\n');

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
  return { code: r.status, json, stderr: r.stderr };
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
