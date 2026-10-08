/**
 * Drive the scripted fake MCP agent (`mcp-agent.mjs` next to this file) from a spec: spawn it, parse its
 * JSON lines, wait for steps, stop it. Plain Node (no Playwright import).
 *
 *   const agent = startMcpAgent({ root: hlg.root, args: ['--ask', 'Which colour?', '--choice', 'Red', '--choice', 'Blue'] });
 *   await agent.waitFor((s) => s.step === 'called' && s.tool === 'hello');
 *   …
 *   await agent.stop();          // ends its stdin: it closes the relay and exits (forced after `ms`)
 *
 * Nothing it starts outlives the test: the agent runs under `spawnNodeWatched` (its stdin is the lifeline —
 * when the test runner dies the pipe ends and the parent-watch preload stops it gracefully), it closes its
 * relay when it stops (the relay exits at the end of its stdin), and `stop()` force-kills the whole tree
 * (`taskkill /T` on Windows) when the graceful stop takes too long. The e2e leftover guard knows both: the
 * agent and — as soon as the agent reports its pid (the `relay` step) — its relay are recorded in the run's
 * ledger (`recordProcess`, project.ts), because the relay's command line (`node
 * tools/cmd/halugraph-mcp.mjs`) names no path and Windows cannot read its environment. On Linux they also
 * get `HOME=<world>`, which the guard reads from /proc.
 *
 * *(OpenCode)* `client: 'opencode'` makes it connect as OpenCode does (spec §6.5): `clientInfo.name` `opencode`, the
 * relay's environment = the `mcp.halugraph.environment` of the project's own `opencode.json` (read from the file —
 * a project without one is refused), a late `notifications/cancelled` after every tool call (`--late-cancel`) and the
 * prompts fetched with placeholder arguments (`--placeholder-prompts`).
 *
 * *(agent compiles)* `compileOnMessage: true` (or `{ reason?, graph? }`) makes it answer every `message` as one that
 * asks for a compile: the YAML edit, `validate`, `compile_request`, `notify` (spec §5.6; `--compile-on-message`).
 */
import type { ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { forceKill, spawnNodeWatched } from '../../src/server/testSpawn';
import { recordProcess } from '../project';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** The fake agent's script (run from the repository: it imports the MCP client from node_modules). */
export const MCP_AGENT = join(REPO, 'e2e', 'fake-agents', 'mcp-agent.mjs');
/** How the leftover guard recognises the agent and its relay by their recorded pids (command-line fragments). */
export const AGENT_COMMAND = 'mcp-agent.mjs';
export const RELAY_COMMAND = 'halugraph-mcp.mjs';

/** One JSON line of the agent (see the header of mcp-agent.mjs for the steps). */
export interface McpAgentStep {
  /** Seconds since the agent started. */
  t: number;
  step: string;
  tool?: string;
  [key: string]: unknown;
}

export interface McpAgent {
  child: ChildProcess;
  /** Every step so far, in order. */
  steps(): McpAgentStep[];
  /** The `called` steps of `tool`, in order. */
  called(tool: string): McpAgentStep[];
  /** Everything the agent wrote to stderr (its relay's lines prefixed `relay: `). */
  stderr(): string;
  /**
   * The first step at index ≥ `from` (default 0) that matches; rejects when the agent exits first or after
   * `timeoutMs` (default 30 s) with the steps and stderr so far.
   */
  waitFor(match: (s: McpAgentStep) => boolean, opts?: { timeoutMs?: number; from?: number; what?: string }): Promise<McpAgentStep>;
  /** End its stdin (the agent then stops). */
  closeStdin(): void;
  /** Resolves with the exit code once it exited. */
  exited(): Promise<number | null>;
  /** Close its stdin and wait for the exit; force-kill the tree after `ms` (default 10 s). Idempotent. */
  stop(ms?: number): Promise<number | null>;
  /** Steps + stderr for failure messages. */
  describe(): string;
}

export interface StartMcpAgentOptions {
  /** The project root (`--root`, and the agent's working folder). */
  root: string;
  /** More options for the agent (`--ask …`, `--error …`, `--attachments`, `--on-shutdown exit` …). */
  args?: string[];
  /** Extra environment (on top of process.env with `HOME=<world>`). */
  env?: NodeJS.ProcessEnv;
  /** The test's temp world (default: the folder holding the root — startProject's layout). */
  world?: string;
  /** The leftover ledger the agent and its relay are recorded in (default `HALUGRAPH_E2E_LEDGER`; '' = none). */
  ledger?: string;
  /** Named by the leftover guard should the agent or its relay outlive the test (e.g. the test's title). */
  label?: string;
  /** *(OpenCode)* Connect as this agent CLI does (see the module header); `args` come after its options. */
  client?: 'opencode';
  /**
   * *(agent compiles)* Handle every `message` as one that asks for a compile (`--compile-on-message`, see mcp-agent.mjs):
   * edit the named graph's YAML, `validate`, `compile_request`, `notify`, Ready — the compile event then comes from a
   * later wait. `reason` → `--compile-reason`, `graph` → `--compile-graph` (default: the main graph, `graph` left out).
   */
  compileOnMessage?: true | { reason?: string; graph?: string };
}

/** *(agent compiles)* The agent's options for `compileOnMessage`. */
export function compileOnMessageArgs(o: StartMcpAgentOptions['compileOnMessage']): string[] {
  if (!o) return [];
  const extra = o === true ? {} : o;
  return ['--compile-on-message', ...(extra.reason !== undefined ? ['--compile-reason', extra.reason] : []), ...(extra.graph !== undefined ? ['--compile-graph', extra.graph] : [])];
}

/**
 * *(OpenCode)* The agent's options for connecting as OpenCode in the project `root`: `--client-name opencode`, a
 * `--relay-env` for each entry of `opencode.json`'s `mcp.halugraph.environment`, `--late-cancel`,
 * `--placeholder-prompts`. Throws when the project has no `opencode.json` (OpenCode would not start the relay).
 */
export function opencodeAgentArgs(root: string): string[] {
  const file = join(root, 'opencode.json');
  if (!existsSync(file)) throw new Error(`no opencode.json in ${root}: OpenCode would not start halugraph's relay there`);
  const config = JSON.parse(readFileSync(file, 'utf8')) as { mcp?: { halugraph?: { environment?: Record<string, string> } } };
  const env = config.mcp?.halugraph?.environment ?? {};
  return ['--client-name', 'opencode', ...Object.entries(env).flatMap(([k, v]) => ['--relay-env', `${k}=${v}`]), '--late-cancel', '--placeholder-prompts'];
}

export function startMcpAgent(opts: StartMcpAgentOptions): McpAgent {
  const world = opts.world ?? dirname(opts.root);
  const env: NodeJS.ProcessEnv = { ...process.env, ...(process.platform === 'win32' ? {} : { HOME: world }), ...opts.env };
  delete env.HALUGRAPH_ROOT;
  const preset = opts.client === 'opencode' ? opencodeAgentArgs(opts.root) : [];
  const child = spawnNodeWatched([MCP_AGENT, '--root', opts.root, ...preset, ...compileOnMessageArgs(opts.compileOnMessage), ...(opts.args ?? [])], { cwd: opts.root, env });
  const ledger = opts.ledger ?? process.env.HALUGRAPH_E2E_LEDGER;
  const who = `${opts.label ? `${opts.label} › ` : ''}fake MCP agent`;
  if (child.pid) recordProcess(ledger, { pid: child.pid, base: world, label: who, command: AGENT_COMMAND });
  const steps: McpAgentStep[] = [];
  let stdoutRest = '';
  let stderr = '';
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const l of [...listeners]) l();
  };
  child.stdout!.setEncoding('utf8').on('data', (d: string) => {
    stdoutRest += d;
    let nl: number;
    while ((nl = stdoutRest.indexOf('\n')) >= 0) {
      const line = stdoutRest.slice(0, nl).replace(/\r$/, '');
      stdoutRest = stdoutRest.slice(nl + 1);
      if (!line.trim()) continue;
      let step: McpAgentStep;
      try {
        step = JSON.parse(line) as McpAgentStep;
      } catch {
        step = { t: -1, step: 'raw', line };
      }
      steps.push(step);
      // the relay runs: the leftover guard must know it before anything can go wrong
      if (step.step === 'relay' && typeof step.pid === 'number') recordProcess(ledger, { pid: step.pid, base: world, label: `${who} › its MCP relay`, command: RELAY_COMMAND });
    }
    notify();
  });
  child.stderr!.setEncoding('utf8').on('data', (d: string) => {
    stderr += d;
  });
  // 'close' (not 'exit'): its last stdout lines are parsed by then
  const exit = new Promise<number | null>((r) => child.once('close', (code) => r(code)));
  let exited = false;
  void exit.then(() => {
    exited = true;
    notify();
  });
  let stopped: Promise<number | null> | null = null;

  const describe = () => `agent steps:\n${steps.map((s) => `  ${JSON.stringify(s).slice(0, 400)}`).join('\n')}\nagent stderr:\n${stderr.slice(-4000)}`;
  const closeStdin = () => {
    try {
      child.stdin!.end();
    } catch {
      // already closed
    }
  };

  return {
    child,
    steps: () => [...steps],
    called: (tool) => steps.filter((s) => s.step === 'called' && s.tool === tool),
    stderr: () => stderr,
    describe,
    closeStdin,
    exited: () => exit,
    waitFor(match, o = {}) {
      const from = o.from ?? 0;
      const timeoutMs = o.timeoutMs ?? 30_000;
      return new Promise((resolvePromise, reject) => {
        const check = () => {
          const hit = steps.slice(from).find(match);
          if (hit) {
            done();
            resolvePromise(hit);
          } else if (exited) {
            done();
            reject(new Error(`the fake MCP agent exited (${child.exitCode}) before ${o.what ?? 'the awaited step'}\n${describe()}`));
          }
        };
        const timer = setTimeout(() => {
          done();
          reject(new Error(`timed out after ${timeoutMs} ms waiting for ${o.what ?? 'a step'} of the fake MCP agent\n${describe()}`));
        }, timeoutMs);
        const done = () => {
          clearTimeout(timer);
          listeners.delete(check);
        };
        listeners.add(check);
        check();
      });
    },
    stop(ms = 10_000) {
      if (!stopped) {
        stopped = (async () => {
          closeStdin();
          const timer = setTimeout(() => forceKill(child), ms);
          try {
            return await exit;
          } finally {
            clearTimeout(timer);
          }
        })();
      }
      return stopped;
    },
  };
}
