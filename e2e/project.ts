/**
 * Harness helpers behind the Playwright `vg` fixture (fixtures.ts) — plain Node, no Playwright import, so
 * vitest can test them too (src/server/e2e-project.test.ts).
 *
 * `startProject` gives a test its own world: a temp project folder (with a space and unicode in its
 * path), a temp `VIBEGRAPH_HOME`, a deterministic git environment and a real server process
 * (`node --import tsx src/server/cli.ts <dir> --port 0 --no-open --ui-dir <ui build>`) whose previews live
 * on their own origin (`previewBaseUrl`, another port). Nothing leaks:
 * a start that fails or times out kills the process and removes the temp folder; `dispose()` stops the
 * server (SIGTERM, SIGKILL after 5 s) and removes the folder. When the process running the harness dies
 * without any teardown (a SIGKILLed Playwright worker), the server stops by itself and removes the temp
 * folder (`parent-watch.mjs`).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(REPO, 'src', 'server', 'cli.ts');
/** Preload of every launched server: it stops when the process that launched it dies (parent-watch.mjs). */
const PARENT_WATCH = pathToFileURL(join(REPO, 'e2e', 'parent-watch.mjs')).href;
const START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 5000;

export interface ClientResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Parsed stdout when the command succeeded, parsed stderr otherwise; null when not JSON. */
  json: any;
}

export interface VgApi {
  get(path: string): Promise<any>;
  post(path: string, body?: unknown): Promise<any>;
  put(path: string, body?: unknown): Promise<any>;
  delete(path: string): Promise<any>;
}

export interface VgProject {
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
  /** Run the project's `tools/cmd/vibegraph-client` with python3 (cwd = project root). */
  client(args: string[], opts?: { timeoutMs?: number; stdin?: string }): Promise<ClientResult>;
  /** JSON calls as the UI makes them (throw on HTTP errors, with the body in the message). */
  api: VgApi;
  /** Everything the server printed so far. */
  output(): string;
  /** Stop the server (SIGTERM) and resolve with its exit code. Idempotent. */
  stop(): Promise<number | null>;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** localStorage key of the UI's tutorial progress (src/ui/tutorial: absent = first visit → invitation). */
export const TUTORIAL_STORAGE_KEY = 'vibegraph.tutorial.v1';

/** What `dismissTutorialInvitation` touches — `globalThis` in the page, a fake in unit tests. */
export interface TutorialScriptEnv {
  location: { origin: string };
  localStorage: { getItem(key: string): string | null; setItem(key: string, value: string): void };
}

/**
 * Browser init script of the `vg` fixture (`context.addInitScript(dismissTutorialInvitation, arg)`):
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

/** JSON helpers for `url` (mutations send `Content-Type: application/json`, like the UI). */
export function makeApi(url: string): VgApi {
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

/** Run `<root>/tools/cmd/vibegraph-client` with python3 (killed after `timeoutMs`, default 30 s). */
export function runClient(root: string, args: string[], opts: { timeoutMs?: number; stdin?: string } = {}): Promise<ClientResult> {
  return new Promise((resolvePromise, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
    delete env.VIBEGRAPH_ROOT;
    const proc = spawn('python3', [join(root, 'tools', 'cmd', 'vibegraph-client'), ...args], { cwd: root, env });
    let stdout = '';
    let stderr = '';
    proc.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    proc.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    proc.stdin.end(opts.stdin ?? '');
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`vibegraph-client ${args.join(' ')} timed out\n${stderr}`));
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

/** Resolve with the exit code once `child` exited; SIGKILL it after `ms`. */
export function waitForExit(child: ChildProcess, ms: number): Promise<number | null> {
  return new Promise((resolvePromise) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolvePromise(child.exitCode);
    const timer = setTimeout(() => child.kill('SIGKILL'), ms);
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
}

/**
 * Spawn `node <args>` and resolve once it printed `listening on <url>` (the URL gets a trailing slash).
 * Rejects — with everything it printed — when the process exits first or the timeout passes; in the
 * latter case the process is killed first, so a failed start never leaves a server running.
 * The server also stops by itself when this process dies, even by SIGKILL (no teardown ran): it gets a
 * stdin pipe that is never written and a preload (`parent-watch.mjs`) that stops it when the pipe ends.
 */
export function launchServer(opts: LaunchOptions): Promise<{ child: ChildProcess; url: string; output: () => string }> {
  const env = { ...(opts.env ?? process.env) };
  if (opts.removeOnOrphan) env.VIBEGRAPH_E2E_ORPHAN_RM = opts.removeOnOrphan;
  else delete env.VIBEGRAPH_E2E_ORPHAN_RM;
  const child = spawn(process.execPath, ['--import', PARENT_WATCH, ...opts.args], { cwd: opts.cwd ?? REPO, env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin!.on('error', () => {}); // never written; only its end matters (to the child)
  opts.onSpawn?.(child);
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
      child.kill('SIGKILL');
      fail(`vibegraph did not start within ${timeoutMs} ms`);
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
    child.once('error', (err) => fail(`vibegraph could not be spawned (${err.message})`));
    child.once('exit', (code) => fail(`vibegraph exited early (${code})`));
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
}

/** Start a server for a fresh temp project; resolves once "listening on <url>" was printed. */
export async function startProject(opts: StartProjectOptions): Promise<VgProject & { dispose(): Promise<void> }> {
  const base = realpathSync(mkdtempSync(join(opts.tmpRoot ?? tmpdir(), 'vg-e2e-')));
  const root = join(base, 'e2e project ✨');
  const name = opts.name ?? 'E2E Project ✨';
  const gitconfig = join(base, 'gitconfig');
  writeFileSync(gitconfig, '');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    VIBEGRAPH_HOME: join(base, 'home'),
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: realpathSync(tmpdir()),
    HOME: base,
  };
  for (const k of ['VIBEGRAPH_PORT', 'VIBEGRAPH_PREVIEW_PORT', 'VIBEGRAPH_POLL', 'VIBEGRAPH_MAX_ATTACHMENT_MB', 'VIBEGRAPH_UI_DIR', 'GIT_DIR', 'GIT_WORK_TREE', 'BROWSER']) delete env[k];
  let launched: Awaited<ReturnType<typeof launchServer>>;
  try {
    launched = await launchServer({
      args: ['--import', 'tsx', CLI, root, '--port', '0', '--no-open', '--ui-dir', opts.uiDir, '--name', name, ...(opts.extraArgs ?? [])],
      env,
      startTimeoutMs: opts.startTimeoutMs,
      removeOnOrphan: base,
    });
  } catch (err) {
    rmSync(base, { recursive: true, force: true });
    throw err;
  }
  const { child, url } = launched;
  let exitCode: Promise<number | null> | null = null;
  const stop = () => {
    if (!exitCode) {
      child.kill('SIGTERM');
      exitCode = waitForExit(child, STOP_TIMEOUT_MS);
    }
    return exitCode;
  };
  const api = makeApi(url);
  let previewBaseUrl: string;
  try {
    previewBaseUrl = String((await api.get('/api/project')).previewBaseUrl);
  } catch (err) {
    await stop();
    rmSync(base, { recursive: true, force: true });
    throw err;
  }
  return {
    url,
    previewBaseUrl,
    root,
    name,
    client: (args, o) => runClient(root, args, o),
    api,
    output: launched.output,
    stop,
    async dispose() {
      await stop();
      rmSync(base, { recursive: true, force: true });
    },
  };
}
