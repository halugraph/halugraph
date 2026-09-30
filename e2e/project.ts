/**
 * Harness helpers behind the Playwright `vg` fixture (fixtures.ts) — plain Node, no Playwright import, so
 * vitest can test them too (src/server/e2e-project.test.ts).
 *
 * `startProject` gives a test its own world: a temp project folder (with a space and unicode in its
 * path), a temp `VIBEGRAPH_HOME`, a deterministic git environment and a real server process
 * (`node --import tsx src/server/cli.ts <dir> --port 0 --no-open --ui-dir <ui build>`) whose previews live
 * on their own origin (`previewBaseUrl`, another port). Nothing leaks:
 * a start that fails or times out kills the process and removes the temp folder; `dispose()` stops the
 * server (POSIX: SIGTERM; Windows, which has no SIGTERM: `POST /api/shutdown` like `vibegraph stop`;
 * forced after 5 s — SIGKILL, on Windows `taskkill /T /F` of the whole tree) and removes the folder
 * (with retries: Windows keeps handles of just-closed files for a moment). When the process running the
 * harness dies without any teardown (a SIGKILLed Playwright worker), the server stops by itself and
 * removes the temp folder (`parent-watch.mjs`; the process handling is shared with the vitest suites:
 * src/server/testSpawn.ts). Runs on Linux and on real Windows (e2e/README.md "Windows").
 */
import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { forceKill, pythonCommand, removeTreeSync, spawnNodeWatched } from '../src/server/testSpawn';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(REPO, 'src', 'server', 'cli.ts');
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
  /** Run the project's `tools/cmd/vibegraph-client` with python3 (Windows: python) (cwd = project root). */
  client(args: string[], opts?: { timeoutMs?: number; stdin?: string }): Promise<ClientResult>;
  /** JSON calls as the UI makes them (throw on HTTP errors, with the body in the message). */
  api: VgApi;
  /** Everything the server printed so far. */
  output(): string;
  /** Stop the server (SIGTERM; Windows: POST /api/shutdown) and resolve with its exit code. Idempotent. */
  stop(): Promise<number | null>;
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
 * Why a page ran without the app's own files, or null. The `vg` fixture collects the browser's failed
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
    return `  ${u.pathname}${u.search} (${failure})${why ? ` — ${why}: an environment problem, not a vibegraph bug` : ''}`;
  });
  return `the page ran without the app's own files, so the failure above may only be its consequence:\n${lines.join('\n')}`;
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

/**
 * Run `<root>/tools/cmd/vibegraph-client` with python3 — on Windows `python` (`python3` there may be the
 * Microsoft Store stub); VIBEGRAPH_TEST_PYTHON overrides (testSpawn.ts `pythonCommand`). Killed after
 * `timeoutMs` (default 30 s).
 */
export function runClient(root: string, args: string[], opts: { timeoutMs?: number; stdin?: string } = {}): Promise<ClientResult> {
  return new Promise((resolvePromise, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
    delete env.VIBEGRAPH_ROOT;
    const proc = spawn(pythonCommand(), [join(root, 'tools', 'cmd', 'vibegraph-client'), ...args], { cwd: root, env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    proc.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    proc.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    proc.stdin.end(opts.stdin ?? '');
    const timer = setTimeout(() => {
      forceKill(proc);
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
    removeWorld(base);
    throw err;
  }
  const { child, url } = launched;
  let exitCode: Promise<number | null> | null = null;
  const stop = () => {
    if (!exitCode) {
      exitCode = waitForExit(child, STOP_TIMEOUT_MS);
      requestStop(child, url);
    }
    return exitCode;
  };
  const api = makeApi(url);
  let previewBaseUrl: string;
  try {
    previewBaseUrl = String((await api.get('/api/project')).previewBaseUrl);
  } catch (err) {
    await stop();
    removeWorld(base);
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
      removeWorld(base);
    },
  };
}

/**
 * Ask a launched server to stop gracefully: SIGTERM (POSIX); on Windows — no SIGTERM, and the harness's
 * servers have no console for a Ctrl+Break — `POST /api/shutdown`, like `vibegraph stop`. A server that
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
