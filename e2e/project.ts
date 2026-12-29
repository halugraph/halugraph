/**
 * Harness helpers behind the Playwright `hlg` fixture (fixtures.ts) — plain Node, no Playwright import, so
 * vitest can test them too (src/server/e2e-project.test.ts).
 *
 * `startProject` gives a test its own world: a temp project folder (with a space and unicode in its
 * path), a temp `HALUGRAPH_HOME`, a deterministic git environment and a real server process
 * (`node --import tsx src/server/cli.ts <dir> --port 0 --no-open --ui-dir <ui build>`) whose previews live
 * on their own origin (`previewBaseUrl`, another port). Nothing leaks:
 * a start that fails or times out kills the process and removes the temp folder; `dispose()` stops the
 * server (POSIX: SIGTERM; Windows, which has no SIGTERM: `POST /api/shutdown` like `halugraph stop`;
 * forced after 5 s — SIGKILL, on Windows `taskkill /T /F` of the whole tree) and removes the folder
 * (with retries: Windows keeps handles of just-closed files for a moment). When the process running the
 * harness dies without any teardown (a SIGKILLed Playwright worker), the server stops by itself and
 * removes the temp folder (`parent-watch.mjs`; the process handling is shared with the vitest suites:
 * src/server/testSpawn.ts). Runs on Linux and on real Windows (e2e/README.md "Windows").
 *
 * *(M5)* `fakeAgents` puts fake `claude` / `codex` / *(OpenCode)* `opencode` CLIs (e2e/fake-agents/; all three
 * unless one is `false`) first on the server's PATH — so the agent launcher finds them and the terminal session's
 * shell runs them — and points `HALUGRAPH_AGENT_PATH` (detection only, src/server/terminal/agents.ts) at them, so a
 * CLI left out (`claude: false`) counts as missing even when a real one is installed. `extraPath` / `env` are the
 * general form (folders prepended to PATH, extra variables).
 *
 * *(OpenCode, spec §11.9)* Every server runs with the OpenCode guards (`worldEnv`: `withOpencodeGuards` of
 * src/cloud/testing/opencodeGuards.ts — no `*_API_KEY` or `OPENCODE_*` of the developer's, no update check, no models
 * download, OpenCode Zen off) and with the four `XDG_*` folders inside the world, absolute: OpenCode and the
 * launcher's model check read its config and `auth.json` there (on Windows they would otherwise use the developer's
 * `USERPROFILE`, which `HOME` does not replace). So a real `opencode` reached by mistake talks to no model, and the
 * launcher sees "no model set up" until a test writes `<XDG_DATA_HOME>/opencode/auth.json` (`opencodeAuthPath`).
 * *(plugins, spec §9.1)* And with the Claude Code guards (`withClaudeGuards` of src/cloud/testing/claudeGuards.ts: no
 * `ANTHROPIC_*`, `CLAUDE_*`, `CLAUDECODE`, Bedrock / Vertex / Foundry variable of the developer's — nor of a Claude Code
 * the run itself is in —, no self-update): a real `claude` reached by mistake finds no sign-in, and a test that runs the
 * real one on purpose (claude-plugins-tui.spec.ts) sets its fake base URL and dummy key in `env`, after the guards.
 *
 * *(M6)* `restart()` stops the server and starts it again on the same project, world, arguments and
 * environment — on the same port and preview port when they are free (an open page reconnects by itself),
 * else on others; the handle (`url`, `previewBaseUrl`, `api`, `stop`, `dispose`, `output`) follows the new
 * server, and the leftover ledger records it.
 */
import type { ChildProcess } from 'node:child_process';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withClaudeGuards } from '../src/cloud/testing/claudeGuards';
import { withOpencodeGuards } from '../src/cloud/testing/opencodeGuards';
import { forceKill, pythonCommand, removeTreeSync, spawnNodeWatched } from '../src/server/testSpawn';
import type { AgentCli } from '../src/shared/types';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(REPO, 'src', 'server', 'cli.ts');
/** The fake agent CLIs (fake-agent.mjs + `claude` / `codex` / `opencode` wrappers for sh and cmd.exe). */
export const FAKE_AGENTS_DIR = join(REPO, 'e2e', 'fake-agents');
const START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 5000;

export interface ClientResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Parsed stdout when the command succeeded, parsed stderr otherwise; null when not JSON. */
  json: any;
}

export interface HlgApi {
  get(path: string): Promise<any>;
  post(path: string, body?: unknown): Promise<any>;
  put(path: string, body?: unknown): Promise<any>;
  delete(path: string): Promise<any>;
}

export interface HlgProject {
  /** Base URL of the server (UI + API), e.g. http://127.0.0.1:43123/ */
  url: string;
  /**
   * Base URL of the previews — their OWN origin (another port), e.g. http://127.0.0.1:43124/preview/.
   * `${previewBaseUrl}latest/` is the newest build; resolve a record's `previewUrl` path against it.
   */
  previewBaseUrl: string;
  /** Absolute project root. */
  root: string;
  /** Project name given at init. */
  name: string;
  /** Run the project's `tools/cmd/halugraph-client` with python3 (Windows: python) (cwd = project root). */
  client(args: string[], opts?: { timeoutMs?: number; stdin?: string }): Promise<ClientResult>;
  /** JSON calls as the UI makes them (throw on HTTP errors, with the body in the message). */
  api: HlgApi;
  /** Everything the server printed so far. */
  output(): string;
  /** Stop the server (SIGTERM; Windows: POST /api/shutdown) and resolve with its exit code. Idempotent. */
  stop(): Promise<number | null>;
  /**
   * *(M6)* Stop the server (when it still runs) and start a new one on the same project, world, arguments
   * and environment — the same port and preview port when they are free, else others (`samePort: true`
   * refuses a new main port instead: an open page could not follow). `url`, `previewBaseUrl`, `api`,
   * `stop`, `dispose` and `output` follow the new server. Calls run one after the other.
   */
  restart(opts?: RestartOptions): Promise<RestartResult>;
  /** *(M5)* The fake agent CLIs of this server (with `fakeAgents`), else undefined. */
  fakeAgents?: FakeAgents;
}

export interface RestartOptions {
  /** Fail when the main port is taken meanwhile (default false: then any free port). */
  samePort?: boolean;
}

export interface RestartResult {
  /** The new server's base URL (`hlg.url`). */
  url: string;
  /** false when the old port was taken meanwhile and the server listens on another one (`url` changed). */
  samePort: boolean;
}

/** What `fakeAgents` installs: per CLI the `--version` answer, or false = not installed. All three by default. */
export interface FakeAgentsOptions {
  /** Default "2.1.285 (Claude Code)". */
  claude?: string | false;
  /** Default "codex-cli 0.159.2"; "0.1.2504251709" is the obsolete CLI (the launcher refuses it). */
  codex?: string | false;
  /**
   * *(OpenCode)* Default "1.18.34"; "0.0.55" is the archived Go `opencode` (outdated: the launcher refuses it),
   * "opencode-ai's postinstall script was not run" a broken npm install (outdated, the reinstall hint).
   */
  opencode?: string | false;
  /** *(assistants)* They answer like an agent that works (`HLG_FAKE_TALKS`, fake-agent.mjs): questions, a build, long replies. */
  talks?: boolean;
}

/** The fake CLIs `installFakeAgents` knows, in the launcher's order. */
export const FAKE_AGENT_CLIS: readonly AgentCli[] = ['claude', 'codex', 'opencode'];

export interface LaunchRecord {
  agent: AgentCli;
  /**
   * The arguments the CLI was started with (the prompt: ["Read AGENTS.md and strictly follow it."]; *(OpenCode)*
   * `["--prompt", "Read AGENTS.md and strictly follow it."]`, or `[]` while no model is set up).
   */
  args: string[];
  /** Its working folder (the project root). */
  cwd: string;
  /**
   * *(OpenCode)* The fake refused the line as the real one does: a bare positional that is not a folder (a prompt
   * passed without `--prompt`) — "Error: Failed to change directory to …", exit 0.
   */
  refused?: true;
}

export interface FakeAgents {
  /** The folder on the server's PATH. */
  dir: string;
  /** Every launch of a fake CLI so far (not `--version`), oldest first. */
  launches(): LaunchRecord[];
}

/**
 * Put the fake CLIs into `<dir>` (created) and return the environment for the server: `dir` first on PATH,
 * `HALUGRAPH_AGENT_PATH=dir`, the versions, the launch log and the node to run them with.
 */
export function installFakeAgents(dir: string, opts: FakeAgentsOptions = {}, baseEnv: NodeJS.ProcessEnv = process.env): { env: NodeJS.ProcessEnv; agents: FakeAgents } {
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(FAKE_AGENTS_DIR, 'fake-agent.mjs'), join(dir, 'fake-agent.mjs'));
  const env: NodeJS.ProcessEnv = { HLG_FAKE_NODE: process.execPath, HALUGRAPH_AGENT_PATH: dir, HLG_FAKE_AGENT_LOG: join(dir, 'launches.jsonl') };
  for (const agent of FAKE_AGENT_CLIS) {
    const version = opts[agent];
    if (version === false) continue;
    for (const f of [agent, `${agent}.cmd`]) copyFileSync(join(FAKE_AGENTS_DIR, f), join(dir, f)); // copyFile keeps the sh wrapper's mode
    if (version !== undefined) env[`HLG_FAKE_${agent.toUpperCase()}_VERSION`] = version;
  }
  if (opts.talks) env.HLG_FAKE_TALKS = '1';
  Object.assign(env, withPath(baseEnv, [dir]));
  const log = env.HLG_FAKE_AGENT_LOG!;
  return {
    env,
    agents: {
      dir,
      launches: () =>
        existsSync(log)
          ? readFileSync(log, 'utf8')
              .split('\n')
              .filter((l) => l.trim() !== '')
              .map((l) => JSON.parse(l) as LaunchRecord)
          : [],
    },
  };
}

/**
 * `env` with `dirs` prepended to its PATH, under the name the environment already uses (Windows: `Path`
 * and `PATH` are one variable, spelled either way).
 */
export function withPath(env: NodeJS.ProcessEnv, dirs: string[], platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  if (dirs.length === 0) return {};
  const key = platform === 'win32' ? (Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'Path') : 'PATH';
  const sep = platform === 'win32' ? ';' : ':';
  const current = env[key];
  return { [key]: [...dirs, ...(current ? [current] : [])].join(sep) };
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Chromium flags of every e2e browser (playwright.config.ts `use.launchOptions.args`; a spec that sets its
 * own launch options spreads them first — `test.use` replaces launchOptions as a whole).
 *
 * `--disable-audio-output`: media plays into Chromium's fake sink (its own clock), never the machine's
 * sound output. With the real device the tests hang on the sound server: a server that does not answer
 * (WSLg's PulseAudio under load; any stalled daemon) delays `playing` by Chromium's connect timeout — 5 s
 * measured, per stream — and an audio test fails. It also keeps the test beeps off the speakers.
 */
export const BROWSER_ARGS: readonly string[] = ['--disable-audio-output'];

/** localStorage key of the UI's tutorial progress (src/ui/tutorial: absent = first visit → invitation). */
export const TUTORIAL_STORAGE_KEY = 'halugraph.tutorial.v1';

/** What `dismissTutorialInvitation` touches — `globalThis` in the page, a fake in unit tests. */
export interface TutorialScriptEnv {
  location: { origin: string };
  localStorage: { getItem(key: string): string | null; setItem(key: string, value: string): void };
}

/**
 * Browser init script of the `hlg` fixture (`context.addInitScript(dismissTutorialInvitation, arg)`):
 * on the UI origin only, a first visit counts as "tutorial invitation dismissed", so the bottom-left
 * invitation card does not sit over the Explorer / Library in tests that are not about it. It never
 * overwrites a stored value (a started tour survives reloads) and never touches other origins (the
 * preview origin's storage belongs to the builds). Opt out with `test.use({ tutorialInvitation: true })`.
 *
 * Playwright serializes it with `toString()`: it must stay self-contained (no imports or module-level
 * references inside).
 */
export function dismissTutorialInvitation(
  arg: { origin: string; key: string },
  env: TutorialScriptEnv = globalThis as unknown as TutorialScriptEnv,
): void {
  try {
    if (env.location.origin !== arg.origin) return;
    if (env.localStorage.getItem(arg.key) === null) env.localStorage.setItem(arg.key, 'dismissed');
  } catch {
    // storage unavailable (opaque origin, blocked site data): the invitation just shows up
  }
}

/** localStorage key of the view per project root (src/ui/state/view.ts: a new project without one opens in the chat). */
export const VIEW_STORAGE_KEY = 'halugraph.view.v1';

/**
 * *(chat first)* Browser init script of the `hlg` fixture: the project `root` opens in the full editor, as if the user had
 * chosen it before. Like {@link dismissTutorialInvitation} it keeps to the UI origin, never overwrites a stored value and
 * must stay self-contained. Opt out with `test.use({ startView: null })`.
 */
export function rememberFullEditor(arg: { origin: string; key: string; root: string }, env: TutorialScriptEnv = globalThis as unknown as TutorialScriptEnv): void {
  try {
    if (env.location.origin !== arg.origin) return;
    if (env.localStorage.getItem(arg.key) === null) env.localStorage.setItem(arg.key, JSON.stringify({ v: 1, projects: { [arg.root]: { view: 'full', shown: [], at: 1 } } }));
  } catch {
    // storage unavailable: the project decides
  }
}

/** localStorage key of **Phone layout** (src/shared/phoneLayout.ts). */
export const PHONE_LAYOUT_STORAGE_KEY = 'halugraph.phone.v1';

/**
 * *(mobile first)* Browser init script of the `hlg` fixture: **Phone layout** as if the user had chosen it before. Like
 * {@link dismissTutorialInvitation} it keeps to the UI origin, never overwrites a stored value and must stay self-contained.
 */
export function rememberPhoneLayout(arg: { origin: string; key: string; choice: 'always' | 'never' }, env: TutorialScriptEnv = globalThis as unknown as TutorialScriptEnv): void {
  try {
    if (env.location.origin !== arg.origin) return;
    if (env.localStorage.getItem(arg.key) === null) env.localStorage.setItem(arg.key, arg.choice);
  } catch {
    // storage unavailable: automatic
  }
}

/** A request the browser gave up on (Playwright `requestfailed`: `request.url()`, `request.failure()?.errorText`). */
export interface FailedRequest {
  url: string;
  failure: string | null;
}

/** Network errors that mean "this machine ran out of something", with what that is. */
const RESOURCE_ERRORS: Record<string, string> = {
  'net::ERR_NO_BUFFER_SPACE': 'the operating system ran out of socket buffer space (Windows WSAENOBUFS)',
  'net::ERR_INSUFFICIENT_RESOURCES': 'the browser or the operating system ran out of resources',
};

/**
 * Why a page ran without the app's own files, or null. The `hlg` fixture collects the browser's failed
 * requests and, when a test failed, adds this as a second error — a page whose stylesheet or script never
 * arrived renders no layout, and the test then fails far away (a click that times out 60 s later).
 * Counted: requests to the UI origin (`uiUrl`) for the app's files. Not counted: loads a navigation or
 * reload aborted, API and WebSocket calls (tests stop servers and break those on purpose), other origins.
 */
export function uiLoadProblem(uiUrl: string, failed: FailedRequest[]): string | null {
  const origin = new URL(uiUrl).origin;
  const own = failed.filter((f) => {
    let u: URL;
    try {
      u = new URL(f.url);
    } catch {
      return false;
    }
    if (u.origin !== origin || f.failure === 'net::ERR_ABORTED') return false;
    return !u.pathname.startsWith('/api/') && u.pathname !== '/ws';
  });
  if (own.length === 0) return null;
  const lines = own.map((f) => {
    const u = new URL(f.url);
    const failure = f.failure ?? 'unknown error';
    const why = RESOURCE_ERRORS[failure];
    return `  ${u.pathname}${u.search} (${failure})${why ? ` — ${why}: an environment problem, not a halugraph bug` : ''}`;
  });
  return `the page ran without the app's own files, so the failure above may only be its consequence:\n${lines.join('\n')}`;
}

/** JSON helpers for `url` (mutations send `Content-Type: application/json`, like the UI). */
export function makeApi(url: string): HlgApi {
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(url + path.replace(/^\//, ''), {
      method,
      headers: method === 'GET' ? {} : { 'content-type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} → HTTP ${res.status}: ${text}`);
    return parse(text) ?? text;
  };
  return {
    get: (p) => call('GET', p),
    post: (p, b) => call('POST', p, b),
    put: (p, b) => call('PUT', p, b),
    delete: (p) => call('DELETE', p),
  };
}

/**
 * Run `<root>/tools/cmd/halugraph-client` with python3 — on Windows `python` (`python3` there may be the
 * Microsoft Store stub); HALUGRAPH_TEST_PYTHON overrides (testSpawn.ts `pythonCommand`). Killed after
 * `timeoutMs` (default 30 s).
 */
export function runClient(root: string, args: string[], opts: { timeoutMs?: number; stdin?: string } = {}): Promise<ClientResult> {
  return new Promise((resolvePromise, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
    delete env.HALUGRAPH_ROOT;
    const proc = spawn(pythonCommand(), [join(root, 'tools', 'cmd', 'halugraph-client'), ...args], { cwd: root, env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    proc.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    proc.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    proc.stdin.end(opts.stdin ?? '');
    const timer = setTimeout(() => {
      forceKill(proc);
      reject(new Error(`halugraph-client ${args.join(' ')} timed out\n${stderr}`));
    }, opts.timeoutMs ?? 30_000);
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr, json: parse(code === 0 ? stdout : stderr) });
    });
  });
}

/**
 * Resolve with the exit code once `child` exited; force it after `ms` (SIGKILL; Windows: `taskkill /T /F`
 * — the server's git / tsx children too).
 */
export function waitForExit(child: ChildProcess, ms: number): Promise<number | null> {
  return new Promise((resolvePromise) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolvePromise(child.exitCode);
    const timer = setTimeout(() => forceKill(child), ms);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolvePromise(code);
    });
  });
}

export interface LaunchOptions {
  /** Arguments after `node` (e.g. `['--import', 'tsx', 'src/server/cli.ts', …]`). */
  args: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Give up (and kill the process) when "listening on <url>" was not printed by then (default 30 s). */
  startTimeoutMs?: number;
  /** Called with the child right after spawning (tests). */
  onSpawn?: (child: ChildProcess) => void;
  /** Folder the server removes when it stops because the launching process died (parent-watch.mjs). */
  removeOnOrphan?: string;
  /**
   * The run's leftover ledger (global-setup.ts): the server's pid, its temp world (`removeOnOrphan`) and
   * `label` are appended for the leftover check at the end of the run. Default `HALUGRAPH_E2E_LEDGER`;
   * '' = none.
   */
  ledger?: string;
  /** What started the server (the test's title) — named when something it started outlives the run. */
  label?: string;
}

/**
 * Spawn `node <args>` and resolve once it printed `listening on <url>` (the URL gets a trailing slash).
 * Rejects — with everything it printed — when the process exits first or the timeout passes; in the
 * latter case the process is killed first, so a failed start never leaves a server running.
 * The server also stops by itself when this process dies, even by SIGKILL (no teardown ran): it gets a
 * stdin pipe that is never written and a preload (`parent-watch.mjs`) that stops it when the pipe ends.
 */
export function launchServer(opts: LaunchOptions): Promise<{ child: ChildProcess; url: string; output: () => string }> {
  // stdin pipe + parent-watch preload; on Windows outside the launcher's kill-on-close job (detached),
  // so a killed worker lets the server stop gracefully and remove its temp world (testSpawn.ts)
  const child = spawnNodeWatched(opts.args, { cwd: opts.cwd ?? REPO, env: opts.env, removeOnOrphan: opts.removeOnOrphan });
  opts.onSpawn?.(child);
  recordServer(opts.ledger ?? process.env.HALUGRAPH_E2E_LEDGER, child.pid, opts.removeOnOrphan, opts.label);
  let output = '';
  const timeoutMs = opts.startTimeoutMs ?? START_TIMEOUT_MS;
  return new Promise((resolvePromise, reject) => {
    let settled = false;
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`${message}:\n${output}`));
    };
    const timer = setTimeout(() => {
      forceKill(child);
      fail(`halugraph did not start within ${timeoutMs} ms`);
    }, timeoutMs);
    const onData = (d: Buffer) => {
      output += d.toString('utf8');
      const m = /listening on (http:\/\/\S+)/.exec(output);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        resolvePromise({ child, url: m[1].endsWith('/') ? m[1] : `${m[1]}/`, output: () => output });
      }
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    child.once('error', (err) => fail(`halugraph could not be spawned (${err.message})`));
    child.once('exit', (code) => fail(`halugraph exited early (${code})`));
  });
}

export interface StartProjectOptions {
  /** Built UI served with --ui-dir. */
  uiDir: string;
  /** Project name (default "E2E Project ✨"). */
  name?: string;
  /** Extra CLI arguments. */
  extraArgs?: string[];
  /** Folder for the temp world (default os.tmpdir()). */
  tmpRoot?: string;
  startTimeoutMs?: number;
  /** *(M5)* Folders put first on the server's PATH (and so on its terminals' PATH). */
  extraPath?: string[];
  /** *(M5)* Extra environment variables for the server (set after the guards of `worldEnv`). */
  env?: Record<string, string>;
  /**
   * *(plugins)* The environment the world is built from (default `process.env`): a test that runs a real agent CLI on
   * purpose gives an allow list instead (claude-plugins-tui.spec.ts: templates/claudeTestEnv.ts).
   */
  baseEnv?: NodeJS.ProcessEnv;
  /** *(M5)* Fake `claude` / `codex` / *(OpenCode)* `opencode` CLIs for the agent launcher (see the module header). */
  fakeAgents?: FakeAgentsOptions;
  /** The leftover ledger and the test's title (see `LaunchOptions`). */
  ledger?: string;
  label?: string;
}

/** A port a restart could not have again: `halugraph: error: [preview ]port N is already in use …` (cli.ts). */
export function portInUse(output: string): { which: 'port' | 'preview port'; port: number } | null {
  const m = /halugraph: error: (preview port|port) (\d+) is already in use/.exec(output);
  return m ? { which: m[1] as 'port' | 'preview port', port: Number(m[2]) } : null;
}

/** One server process of a project handle: stopped once (idempotent), however often `stop` is called. */
interface Running {
  child: ChildProcess;
  url: string;
  output: () => string;
  stop(): Promise<number | null>;
}

function running(launched: Awaited<ReturnType<typeof launchServer>>): Running {
  let exitCode: Promise<number | null> | null = null;
  return {
    ...launched,
    stop() {
      if (!exitCode) {
        exitCode = waitForExit(launched.child, STOP_TIMEOUT_MS);
        requestStop(launched.child, launched.url);
      }
      return exitCode;
    },
  };
}

/** Variables of the developer's environment a test server never sees (they would change what it does). */
const STRIPPED_VARS = ['HALUGRAPH_PORT', 'HALUGRAPH_PREVIEW_PORT', 'HALUGRAPH_POLL', 'HALUGRAPH_MAX_ATTACHMENT_MB', 'HALUGRAPH_NO_TERMINAL', 'HALUGRAPH_UI_DIR', 'HALUGRAPH_AGENT_PATH', 'GIT_DIR', 'GIT_WORK_TREE', 'BROWSER'];

/** *(OpenCode)* The four XDG folders of a world (absolute, inside it), where OpenCode keeps its config, data, cache, state. */
export function worldXdg(base: string): Record<'XDG_CONFIG_HOME' | 'XDG_DATA_HOME' | 'XDG_CACHE_HOME' | 'XDG_STATE_HOME', string> {
  return {
    XDG_CONFIG_HOME: join(base, '.config'),
    XDG_DATA_HOME: join(base, '.local', 'share'),
    XDG_CACHE_HOME: join(base, '.cache'),
    XDG_STATE_HOME: join(base, '.local', 'state'),
  };
}

/**
 * *(OpenCode)* Where `opencode auth login` would leave its sign-ins in the world `base` (`<XDG_DATA_HOME>/opencode/
 * auth.json`): a test writes it to tell the launcher a model is set up (spec §11.6 *A model set up?*).
 */
export function opencodeAuthPath(base: string): string {
  return join(worldXdg(base).XDG_DATA_HOME, 'opencode', 'auth.json');
}

/**
 * The environment of a test server in the world `base` (see the module header): `baseEnv` with its own
 * `HALUGRAPH_HOME`, git configuration (`<base>/gitconfig`) and `HOME`, the XDG folders inside the world, the
 * OpenCode guards (no `*_API_KEY`, no `OPENCODE_*` of the developer's), *(plugins)* the Claude Code guards (no
 * `ANTHROPIC_*`, `CLAUDE_*`, `CLAUDECODE` …), `HALUGRAPH_NO_UPDATE=1`, and none of `STRIPPED_VARS` (`BROWSER` among
 * them: the servers start with `--no-open`).
 */
export function worldEnv(base: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = withClaudeGuards(withOpencodeGuards({
    ...baseEnv,
    HALUGRAPH_HOME: join(base, 'home'),
    // (installers, spec §14.10) no automatic update check in any test world (a checkout never updates anyway)
    HALUGRAPH_NO_UPDATE: '1',
    GIT_CONFIG_GLOBAL: join(base, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: realpathSync(tmpdir()),
    HOME: base,
    ...worldXdg(base),
  }));
  for (const k of STRIPPED_VARS) delete env[k];
  return env;
}

/** Start a server for a fresh temp project; resolves once "listening on <url>" was printed. */
export async function startProject(opts: StartProjectOptions): Promise<HlgProject & { dispose(): Promise<void> }> {
  const base = realpathSync(mkdtempSync(join(opts.tmpRoot ?? tmpdir(), 'hlg-e2e-')));
  const root = join(base, 'e2e project ✨');
  const name = opts.name ?? 'E2E Project ✨';
  writeFileSync(join(base, 'gitconfig'), '');
  const env = worldEnv(base, opts.baseEnv);
  Object.assign(env, withPath(env, opts.extraPath ?? []), opts.env ?? {});
  let fakeAgents: FakeAgents | undefined;
  if (opts.fakeAgents) {
    const installed = installFakeAgents(join(base, 'fake agents'), opts.fakeAgents, env);
    Object.assign(env, installed.env);
    fakeAgents = installed.agents;
  }
  // the restart's port arguments come last: they win over a --port / --preview-port in extraArgs
  const launch = (ports: string[], label: string | undefined) =>
    launchServer({
      args: ['--import', 'tsx', CLI, root, '--port', '0', '--no-open', '--ui-dir', opts.uiDir, '--name', name, ...(opts.extraArgs ?? []), ...ports],
      env,
      startTimeoutMs: opts.startTimeoutMs,
      removeOnOrphan: base,
      ledger: opts.ledger,
      label,
    });
  let server: Running;
  try {
    server = running(await launch([], opts.label));
  } catch (err) {
    removeWorld(base);
    throw err;
  }
  const api = makeApi(server.url);
  let previewBaseUrl: string;
  try {
    previewBaseUrl = String((await api.get('/api/project')).previewBaseUrl);
  } catch (err) {
    await server.stop();
    removeWorld(base);
    throw err;
  }
  /** What the servers before the current one printed (output() keeps it across restarts). */
  let earlierOutput = '';
  let restarts = 0;
  let queue: Promise<unknown> = Promise.resolve();

  const restartNow = async (o: RestartOptions): Promise<RestartResult> => {
    await server.stop();
    earlierOutput += server.output();
    const port = String(new URL(server.url).port);
    const previewPort = String(new URL(previewBaseUrl).port);
    const label = opts.label ? `${opts.label} (restart ${++restarts})` : undefined;
    // the same ports; a preview port taken meanwhile → another one; a main port taken → another one too
    // (unless samePort). Each failed try is a server that never listened: launchServer already reaped it.
    const tries: string[][] = [['--port', port, '--preview-port', previewPort], ['--port', port, '--preview-port', '0'], ['--port', '0', '--preview-port', '0']];
    let launched: Awaited<ReturnType<typeof launchServer>> | null = null;
    for (let i = 0; !launched; ) {
      try {
        launched = await launch(tries[i], label);
      } catch (err) {
        const message = (err as Error).message;
        const busy = portInUse(message);
        if (busy?.which === 'preview port' && i === 0) i = 1;
        else if (busy?.which === 'port' && i < 2 && !o.samePort) i = 2;
        else if (busy?.which === 'port' && o.samePort) throw new Error(`restart: port ${port} was taken meanwhile by another program (samePort: an open page could not follow)\n${message}`);
        else throw err;
      }
    }
    server = running(launched);
    previewBaseUrl = String((await makeApi(server.url).get('/api/project')).previewBaseUrl);
    return { url: server.url, samePort: String(new URL(server.url).port) === port };
  };

  const handle: HlgProject & { dispose(): Promise<void> } = {
    get url() {
      return server.url;
    },
    get previewBaseUrl() {
      return previewBaseUrl;
    },
    root,
    name,
    client: (args, o) => runClient(root, args, o),
    // follows the current server (a restart may move it to another port)
    api: {
      get: (p) => makeApi(server.url).get(p),
      post: (p, b) => makeApi(server.url).post(p, b),
      put: (p, b) => makeApi(server.url).put(p, b),
      delete: (p) => makeApi(server.url).delete(p),
    },
    output: () => earlierOutput + server.output(),
    stop: () => server.stop(),
    restart(o: RestartOptions = {}) {
      const next = queue.then(() => restartNow(o));
      queue = next.catch(() => undefined);
      return next;
    },
    fakeAgents,
    async dispose() {
      await queue;
      await server.stop();
      removeWorld(base);
    },
  };
  return handle;
}

/**
 * Ask a launched server to stop gracefully: SIGTERM (POSIX); on Windows — no SIGTERM, and the harness's
 * servers have no console for a Ctrl+Break — `POST /api/shutdown`, like `halugraph stop`. A server that
 * cannot be reached is left to waitForExit's forced kill.
 */
export function requestStop(child: ChildProcess, url: string, platform: NodeJS.Platform = process.platform): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (platform !== 'win32') {
    child.kill('SIGTERM');
    return;
  }
  fetch(new URL('api/shutdown', url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(STOP_TIMEOUT_MS) })
    .then((res) => res.body?.cancel())
    .catch(() => undefined);
}

/** Remove a temp world (retried for at most 10 s in total: Windows reports EBUSY / EPERM / ENOTEMPTY while handles close). */
function removeWorld(dir: string): void {
  removeTreeSync(dir);
}

// ---------------------------------------------------------------------------------------------------------
// The leftover guard (global-setup.ts): nothing an e2e run starts may outlive it (e2e/AGENTS.md rule 9)
// ---------------------------------------------------------------------------------------------------------

/**
 * One launched server: its pid, its temp world and what started it. *(M6)* Or, with `command`, another
 * process a test started (`recordProcess`): a leftover while that pid runs a command line containing
 * `command` — for processes nothing else names, like the MCP relay (`node tools/cmd/halugraph-mcp.mjs`,
 * a relative path; Windows cannot read its environment).
 */
export interface LedgerEntry {
  pid: number;
  base: string;
  label?: string;
  /** *(M6)* A recorded process: a fragment of its command line (a reused pid running something else is not ours). */
  command?: string;
}

/** A process that outlived its test. */
export interface Leftover {
  pid: number;
  name: string;
  /** Why it counts as ours (which world, and how it was recognised). */
  why: string;
  commandLine: string;
  /** The label of the server whose world it belongs to. */
  label?: string;
}

function recordServer(ledger: string | undefined, pid: number | undefined, base: string | undefined, label: string | undefined): void {
  if (!ledger || !pid || !base) return;
  const entry: LedgerEntry = { pid, base, ...(label ? { label } : {}) };
  appendFileSync(ledger, `${JSON.stringify(entry)}\n`); // one small write per line: safe across workers
}

/**
 * *(M6)* Record a process a test started that the guard could not recognise otherwise (its command line
 * names no world; on Windows its environment cannot be read): the fake MCP agent and its relay
 * (fake-agents/mcp-agent-driver.ts). `command` is a fragment of its command line. No ledger → nothing.
 */
export function recordProcess(ledger: string | undefined, entry: LedgerEntry & { command: string }): void {
  if (!ledger || !Number.isInteger(entry.pid) || entry.pid <= 0 || !entry.base || !entry.command) return;
  const line: LedgerEntry = { pid: entry.pid, base: entry.base, ...(entry.label ? { label: entry.label } : {}), command: entry.command };
  appendFileSync(ledger, `${JSON.stringify(line)}\n`);
}

/** The ledger's entries (garbage lines skipped; a missing file is empty). */
export function readLedger(file: string): LedgerEntry[] {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out: LedgerEntry[] = [];
  for (const line of text.split('\n')) {
    try {
      const e = JSON.parse(line) as Partial<LedgerEntry>;
      if (Number.isInteger(e.pid) && typeof e.base === 'string' && e.base) {
        out.push({ pid: e.pid!, base: e.base, ...(typeof e.label === 'string' ? { label: e.label } : {}), ...(typeof e.command === 'string' && e.command ? { command: e.command } : {}) });
      }
    } catch {
      // not a ledger line
    }
  }
  return out;
}

/** `text` names a path at or inside `base` (not a neighbour like `<base>-other`). */
function namesWorld(text: string, base: string, platform: NodeJS.Platform): boolean {
  const hay = platform === 'win32' ? text.toLowerCase() : text;
  const needle = platform === 'win32' ? base.toLowerCase() : base;
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    const next = hay[at + needle.length];
    if (next === undefined || next === '/' || next === '\\' || next === '"' || next === "'" || next === ' ' || next === '\0' || next === ';' || next === ':') return true;
  }
  return false;
}

/** A recorded process's command line still runs `command` (Windows: any letter case and slash direction). */
function commandRuns(commandLine: string, command: string, platform: NodeJS.Platform): boolean {
  if (platform !== 'win32') return commandLine.includes(command);
  const norm = (t: string) => t.toLowerCase().replace(/\\/g, '/');
  return norm(commandLine).includes(norm(command));
}

interface ProcRow {
  pid: number;
  ppid: number;
  name: string;
  commandLine: string;
  /** Linux: the environment (NUL-separated), when readable. */
  environ?: string;
}

function linuxRows(): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const n of readdirSync('/proc')) {
    if (!/^\d+$/.test(n)) continue;
    try {
      const stat = readFileSync(`/proc/${n}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      const fields = stat.slice(close + 2).split(' ');
      if (fields[0] === 'Z') continue; // dead, waiting for its parent to reap it
      let environ = '';
      try {
        environ = readFileSync(`/proc/${n}/environ`, 'utf8');
      } catch {
        // another user's process
      }
      rows.push({ pid: Number(n), ppid: Number(fields[1]), name: stat.slice(stat.indexOf('(') + 1, close), commandLine: readFileSync(`/proc/${n}/cmdline`, 'utf8').replace(/\0/g, ' ').trim(), environ });
    } catch {
      // gone meanwhile
    }
  }
  return rows;
}

function psRows(): ProcRow[] {
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,comm=,args='], { encoding: 'utf8' });
  return (r.stdout ?? '').split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), name: m[3], commandLine: m[4] }] : [];
  });
}

function windowsRows(): ProcRow[] {
  const script = "Get-CimInstance -Query 'SELECT ProcessId, ParentProcessId, Name, CommandLine FROM Win32_Process' | ForEach-Object { [pscustomobject]@{ p = [int]$_.ProcessId; pp = [int]$_.ParentProcessId; n = [string]$_.Name; c = [string]$_.CommandLine } } | ConvertTo-Json -Compress";
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  try {
    const list = JSON.parse(r.stdout || '[]') as { p: number; pp: number; n: string; c: string }[];
    return (Array.isArray(list) ? list : [list]).map((x) => ({ pid: x.p, ppid: x.pp, name: x.n, commandLine: x.c ?? '' }));
  } catch {
    throw new Error(`e2e leftover check: cannot list the processes (${r.error?.message ?? r.stderr?.slice(0, 300) ?? 'no output'})`);
  }
}

/**
 * The processes that belong to a recorded world: the command line
 * names the world; Linux also: an environment variable points into it (the server gives HOME=<world> to
 * everything it starts, terminals included); Windows also: a pseudo console (conhost / OpenConsole) whose
 * parent is a recorded server that is gone (or is itself left over) — what a leaked terminal child holds.
 * *(M6)* And every recorded process (`recordProcess`, an entry with `command`) whose pid still runs that
 * command — the MCP relay, which nothing else names on Windows.
 */
export function findLeftovers(entries: readonly LedgerEntry[], platform: NodeJS.Platform = process.platform): Leftover[] {
  if (!entries.length) return [];
  const rows = platform === 'win32' ? windowsRows() : platform === 'linux' ? linuxRows() : psRows();
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const out = new Map<number, Leftover>();
  for (const r of rows) {
    for (const e of entries) {
      let why = '';
      if (namesWorld(r.commandLine, e.base, platform)) why = `command line names ${e.base}`;
      else if (r.environ?.split('\0').some((kv) => namesWorld(kv.slice(kv.indexOf('=') + 1), e.base, platform))) why = `environment points into ${e.base}`;
      if (why) {
        out.set(r.pid, { pid: r.pid, name: r.name, why, commandLine: r.commandLine, ...(e.label ? { label: e.label } : {}) });
        break;
      }
    }
  }
  for (const e of entries) {
    if (!e.command || out.has(e.pid)) continue;
    const r = byPid.get(e.pid);
    if (!r || !commandRuns(r.commandLine, e.command, platform)) continue; // gone, or the pid now runs something else
    out.set(r.pid, { pid: r.pid, name: r.name, why: `recorded ${e.command} process of ${e.base}`, commandLine: r.commandLine, ...(e.label ? { label: e.label } : {}) });
  }
  if (platform === 'win32') {
    // servers only: a recorded process's own console host (the relay's, spawned windowsHide) ends with it
    const servers = new Map(entries.filter((e) => !e.command).map((e) => [e.pid, e]));
    for (const r of rows) {
      const e = servers.get(r.ppid);
      if (!e || !/^(conhost|OpenConsole)\.exe$/i.test(r.name)) continue;
      const parent = byPid.get(r.ppid);
      if (parent && !out.has(parent.pid)) continue; // the pid now belongs to an unrelated live process
      out.set(r.pid, { pid: r.pid, name: r.name, why: `pseudo console of server ${e.pid} (${e.base})`, commandLine: r.commandLine, ...(e.label ? { label: e.label } : {}) });
    }
  }
  return [...out.values()].sort((a, b) => a.pid - b.pid);
}

export interface PrepareRunOptions {
  /** Build the UI into `outDir` (global-setup.ts: `vite build`); it must leave an index.html there. */
  build: (outDir: string) => void;
  /** Where the workers read HALUGRAPH_E2E_LEDGER / HALUGRAPH_E2E_UI_DIR (default process.env). */
  env?: NodeJS.ProcessEnv;
  /** Folder for the run's temp folders (default os.tmpdir()). */
  tmpRoot?: string;
  /** The end-of-run check of the ledger (default `assertNoLeftovers`). */
  leftovers?: (ledger: string) => Promise<void>;
}

/**
 * The global setup (global-setup.ts) as plain, tested Node: a temp folder for the leftover ledger
 * (`HALUGRAPH_E2E_LEDGER`) and one UI build per run into a temp folder (`HALUGRAPH_E2E_UI_DIR`) — or the
 * build already there (`HALUGRAPH_E2E_UI_DIR` with an index.html: reused and kept). Returns the teardown:
 * the leftover check, then both temp folders removed. A build that fails (or leaves no index.html) removes
 * both before the error goes up — before, each failed build left two folders in the temp folder.
 */
export async function prepareRun(opts: PrepareRunOptions): Promise<() => Promise<void>> {
  const env = opts.env ?? process.env;
  const root = opts.tmpRoot ?? tmpdir();
  const ledgerDir = mkdtempSync(join(root, 'hlg-e2e-ledger-'));
  const ledger = join(ledgerDir, 'servers.jsonl');
  const checkLeftovers = async () => {
    try {
      await (opts.leftovers ?? ((l: string) => assertNoLeftovers(l)))(ledger);
    } finally {
      removeTreeSync(ledgerDir);
    }
  };
  const given = env.HALUGRAPH_E2E_UI_DIR;
  if (given && existsSync(join(given, 'index.html'))) {
    env.HALUGRAPH_E2E_LEDGER = ledger;
    return checkLeftovers;
  }
  const dir = mkdtempSync(join(root, 'hlg-e2e-ui-'));
  try {
    opts.build(dir);
    if (!existsSync(join(dir, 'index.html'))) throw new Error(`e2e global setup: the UI build in ${dir} has no index.html`);
  } catch (err) {
    removeTreeSync(dir);
    removeTreeSync(ledgerDir);
    throw err;
  }
  env.HALUGRAPH_E2E_LEDGER = ledger;
  env.HALUGRAPH_E2E_UI_DIR = dir;
  return async () => {
    removeTreeSync(dir); // Windows: handles close late (bounded retries)
    await checkLeftovers();
  };
}

/**
 * The end-of-run check: leftovers get `graceMs` to end by themselves (a server's shutdown is still ending
 * its terminals), then whatever is left is ended and the check throws, naming each process and its test.
 */
export async function assertNoLeftovers(ledger: string, opts: { graceMs?: number } = {}): Promise<void> {
  const entries = readLedger(ledger);
  if (!entries.length) return;
  const until = Date.now() + (opts.graceMs ?? 10_000);
  let left = findLeftovers(entries);
  while (left.length && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 300));
    left = findLeftovers(entries);
  }
  if (!left.length) return;
  for (const l of left) forceKill(l.pid);
  const lines = left.map((l) => `  pid ${l.pid} ${l.name} — ${l.why}${l.label ? ` (test: ${l.label})` : ''}\n      ${l.commandLine.slice(0, 200)}`);
  const consoles = left.some((l) => /^(conhost|OpenConsole)\.exe$/i.test(l.name))
    ? '\nA leaked pseudo console means a terminal child outlived its server: the processes attached to it (a Git Bash, its jobs) are not named here — look for processes whose parent is gone (e2e/README.md › Windows).'
    : '';
  throw new Error(`e2e: ${left.length} process(es) outlived their test (ended now; e2e/AGENTS.md rule 9):\n${lines.join('\n')}${consoles}`);
}
