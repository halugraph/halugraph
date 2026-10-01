/**
 * Test-only helpers (never imported by the server or the CLI, so never bundled) for tests that run real
 * processes — on Linux / macOS and on real Windows (spec §10 "Verification").
 *
 * `spawnNodeWatched`: spawn a Node process that never outlives the process that spawned it — the test
 * runner — even when that runner is SIGKILLed (a tool or CI timeout) and no `afterAll` runs. Same
 * protection as the e2e harness (`launchServer` in e2e/project.ts, e2e/AGENTS.md rule 9): the child gets
 * a stdin pipe nobody writes to plus the `e2e/parent-watch.mjs` preload. The OS closes that pipe when the
 * runner dies, however it dies; the child then stops gracefully (its own stop-signal handler, like a
 * test's teardown), forced after 10 s; a child still starting (no handler yet) exits at once.
 * Keep stdin a pipe (a child that reads stdin cannot use this) and never spawn a server around it.
 *
 * Windows has two twists:
 *  - Node puts every child it spawns into a kill-on-close job object: when the runner dies, its
 *    (non-detached) children are TERMINATED ~0.3 s later — no handler, no cleanup. So by default a
 *    watched child is spawned `detached` on Windows (outside the job, no console): the stdin pipe ends
 *    and parent-watch stops it gracefully, exactly as on POSIX.
 *  - There are no POSIX signals. `child.kill(anything)` is TerminateProcess — no handler runs, exit
 *    code 1. What a user can send is a console control event: Ctrl+C (Node: SIGINT) and Ctrl+Break
 *    (SIGBREAK), delivered to every process attached to a console. A test that sends signals spawns with
 *    `signals: true`: the child then gets its OWN hidden console (`windowsHide` with piped stdio →
 *    CREATE_NO_WINDOW; it stays in the runner's job — should the runner die, it is killed at once, it
 *    never outlives it), and `signalChild` delivers a real Ctrl+C / Ctrl+Break to that console through a
 *    small PowerShell helper (FreeConsole → AttachConsole(pid) → GenerateConsoleCtrlEvent) — the same
 *    event a terminal sends, and it never reaches the test runner's own console. SIGTERM does not exist
 *    there: `gracefulStopSignal()` names the signal a test uses to "ask a server to stop" (SIGTERM on
 *    POSIX, SIGBREAK on Windows).
 *
 * `forceKill`: the last resort — SIGKILL on POSIX, `taskkill /PID <pid> /T /F` (the whole tree: the
 * server's git / tsx children too) on Windows. `removeTree`: fs.rm retried for at most 10 s in total
 * (Windows: antivirus, indexers and just-exited processes hold handles for a moment → EBUSY / EPERM /
 * ENOTEMPTY).
 * `pythonCommand`: the python that runs the agent client in tests (`python3`; on Windows `python`,
 * because `python3` there may be the Microsoft Store stub; HALUGRAPH_TEST_PYTHON overrides both).
 *
 * Used by every test that starts a real server: src/server/cli.test.ts, src/server/scripts.test.ts,
 * src/server/testSpawn.test.ts, client/tests/client-server.test.ts, e2e/project.ts.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** `node --import <this>` stops the process once its stdin pipe ends. */
export const PARENT_WATCH_URL = pathToFileURL(path.join(REPO, 'e2e', 'parent-watch.mjs')).href;

export interface WatchedSpawnOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** A folder the child removes when it stops because the runner died (a temp project). */
  removeOnOrphan?: string;
  /**
   * Own process group (a test signals the whole group like a terminal's Ctrl+C). POSIX only (Windows has
   * no process groups to signal; use `signals` there).
   */
  detached?: boolean;
  /**
   * The test will `signalChild` this child. Windows: the child keeps its own hidden console inside the
   * runner's job (see the module header). POSIX: no effect.
   */
  signals?: boolean;
}

/** `node --import parent-watch <args…>` with stdio pipes (stdin: the parent-death signal, never written). */
export function spawnNodeWatched(args: readonly string[], opts: WatchedSpawnOptions = {}): ChildProcess {
  const env = { ...(opts.env ?? process.env) };
  if (opts.removeOnOrphan) env.HALUGRAPH_E2E_ORPHAN_RM = opts.removeOnOrphan;
  else delete env.HALUGRAPH_E2E_ORPHAN_RM;
  const win = process.platform === 'win32';
  if (opts.detached && win) throw new Error('spawnNodeWatched: detached (a process group to signal) is POSIX only — use signals: true on Windows');
  const child = spawn(process.execPath, ['--import', PARENT_WATCH_URL, ...args], {
    cwd: opts.cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    // Windows: detached = outside the runner's kill-on-close job (a dying runner lets it stop gracefully)
    detached: win ? !opts.signals : (opts.detached ?? false),
    // Windows: all stdio piped + windowsHide → CREATE_NO_WINDOW: the child's own, invisible console, so
    // a Ctrl+C sent to it (signalChild) reaches the child and its children only
    windowsHide: true,
  });
  child.stdin!.on('error', () => {}); // never written; only its end matters (to the child)
  return child;
}

/** The signal a test sends to ask a server to stop (POSIX: SIGTERM; Windows has none — Ctrl+Break). */
export function gracefulStopSignal(platform: NodeJS.Platform = process.platform): 'SIGTERM' | 'SIGBREAK' {
  return platform === 'win32' ? 'SIGBREAK' : 'SIGTERM';
}

export type TestSignal = 'SIGINT' | 'SIGTERM' | 'SIGBREAK' | 'SIGHUP';

/** Console control event numbers (wincon.h). */
const CTRL_EVENTS: Partial<Record<TestSignal, number>> = { SIGINT: 0, SIGBREAK: 1 };

/**
 * PowerShell source that attaches to `pid`'s console and generates the events (in order, so two events
 * arrive as one burst). Its own handler swallows them (Ctrl+Break would otherwise end PowerShell too).
 * Exit codes: 0 sent, 2 cannot attach (no such process / no console), 3 GenerateConsoleCtrlEvent failed.
 */
export function consoleCtrlScript(pid: number, events: readonly number[]): string {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`consoleCtrlScript: bad pid ${pid}`);
  if (!events.length || events.some((e) => e !== 0 && e !== 1)) throw new Error(`consoleCtrlScript: events must be 0 (Ctrl+C) or 1 (Ctrl+Break), got ${events.join(',')}`);
  const cs = [
    'using System; using System.Runtime.InteropServices;',
    'public static class HlgConsoleCtrl {',
    '  public delegate bool Handler(uint ctrlType);',
    '  static readonly Handler Swallow = t => true;',
    '  [DllImport("kernel32.dll")] static extern bool FreeConsole();',
    '  [DllImport("kernel32.dll")] static extern bool AttachConsole(uint pid);',
    '  [DllImport("kernel32.dll")] static extern bool SetConsoleCtrlHandler(Handler h, bool add);',
    '  [DllImport("kernel32.dll")] static extern bool GenerateConsoleCtrlEvent(uint ev, uint group);',
    '  public static int Send(uint pid, uint[] events) {',
    '    FreeConsole();',
    '    if (!AttachConsole(pid)) return 2;',
    '    SetConsoleCtrlHandler(Swallow, true);',
    '    foreach (uint e in events) if (!GenerateConsoleCtrlEvent(e, 0)) return 3;',
    '    System.Threading.Thread.Sleep(200);', // let the events reach the target before this process detaches
    '    return 0;',
    '  }',
    '}',
  ].join('\n');
  return `Add-Type -TypeDefinition @'\n${cs}\n'@\nexit [HlgConsoleCtrl]::Send(${pid}, [uint32[]]@(${events.join(',')}))`;
}

/**
 * Deliver real console control events (Ctrl+C = SIGINT, Ctrl+Break = SIGBREAK) to the console of `pid`
 * (Windows only; the child must have its own console — spawnNodeWatched with `signals: true`).
 */
export function sendConsoleCtrl(pid: number, signals: readonly ('SIGINT' | 'SIGBREAK')[]): void {
  if (process.platform !== 'win32') throw new Error('sendConsoleCtrl: Windows only');
  const script = consoleCtrlScript(
    pid,
    signals.map((s) => CTRL_EVENTS[s]!),
  );
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const r = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, encoding: 'utf8', timeout: 30_000 });
  if (r.status !== 0) throw new Error(`could not send ${signals.join(' + ')} to pid ${pid} (powershell exit ${r.status ?? r.signal}): ${r.stderr || r.stdout || r.error?.message}`);
}

/**
 * Send stop signals the way a user would: POSIX → `kill` each in order; Windows → the console control
 * events (SIGINT = Ctrl+C, SIGBREAK = Ctrl+Break) in one burst. SIGTERM / SIGHUP cannot be sent to a
 * process on Windows (it has no such thing) → an error, so a test never silently kills instead.
 */
export function signalChild(child: ChildProcess, ...signals: TestSignal[]): void {
  if (process.platform !== 'win32') {
    for (const s of signals) child.kill(s);
    return;
  }
  const bad = signals.filter((s) => CTRL_EVENTS[s] === undefined);
  if (bad.length) throw new Error(`signalChild: ${bad.join(', ')} cannot be sent on Windows (only SIGINT = Ctrl+C and SIGBREAK = Ctrl+Break)`);
  sendConsoleCtrl(child.pid!, signals as ('SIGINT' | 'SIGBREAK')[]);
}

/** taskkill argv that ends `pid` and all its descendants at once (Windows). */
export function taskkillArgs(pid: number): string[] {
  return ['/PID', String(pid), '/T', '/F'];
}

/** Last resort: SIGKILL (POSIX) / `taskkill /PID <pid> /T /F` (Windows: the whole process tree). */
export function forceKill(target: ChildProcess | number): void {
  const pid = typeof target === 'number' ? target : target.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', taskkillArgs(pid), { windowsHide: true, stdio: 'ignore', timeout: 15_000 });
    return;
  }
  try {
    if (typeof target === 'number') process.kill(pid, 'SIGKILL');
    else target.kill('SIGKILL');
  } catch {
    // already gone
  }
}

/** removeTree gives up after this long in total (well inside a 30 s afterAll hook). */
export const REMOVE_TREE_BUDGET_MS = 10_000;
const REMOVE_TREE_RETRY: Record<'win32' | 'posix', ReadonlySet<string>> = {
  win32: new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EMFILE', 'ENFILE']),
  posix: new Set(['ENOTEMPTY', 'EBUSY', 'EMFILE', 'ENFILE']),
};

export interface RemoveTreeOptions<R = Promise<void>> {
  platform?: NodeJS.Platform;
  /** Tests: the single removal attempt, the wait and the clock. */
  rm?: (dir: string) => R;
  sleep?: (ms: number) => R;
  now?: () => number;
}

/**
 * The retry policy of removeTree / removeTreeSync (see there): ms to wait before the next attempt after
 * one failed with `code`, or null to give up (not a transient code, or the total budget would be crossed).
 */
export function removeTreeRetryWait(code: string | undefined, attempt: number, elapsedMs: number, platform: NodeJS.Platform = process.platform): number | null {
  if (!REMOVE_TREE_RETRY[platform === 'win32' ? 'win32' : 'posix'].has(String(code))) return null;
  const wait = Math.min(25 * 2 ** attempt, 500);
  return elapsedMs + wait > REMOVE_TREE_BUDGET_MS ? null : wait;
}

/**
 * fs.rm(recursive, force), retried as a WHOLE for at most REMOVE_TREE_BUDGET_MS: Windows reports EBUSY /
 * EPERM / EACCES / ENOTEMPTY while antivirus, indexers or a just-exited process still hold handles (any
 * platform: ENOTEMPTY / EBUSY when something writes meanwhile). Not fs.rm's own `maxRetries`: those are
 * per ENTRY with a linear backoff (retryDelay × attempt, and a folder is re-walked on each retry), so
 * 20 × 100 ms is ~21 s for each held file and a tree with several of them could stall a hook for
 * minutes. Each attempt removes what it can; the next one continues (waits 25 ms doubling up to 500 ms).
 */
export async function removeTree(dir: string, opts: RemoveTreeOptions = {}): Promise<void> {
  const rm = opts.rm ?? ((d: string) => fsp.rm(d, { recursive: true, force: true }));
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const start = now();
  for (let attempt = 0; ; attempt++) {
    try {
      return await rm(dir);
    } catch (err) {
      const wait = removeTreeRetryWait((err as NodeJS.ErrnoException).code, attempt, now() - start, opts.platform);
      if (wait === null) throw err;
      await sleep(wait);
    }
  }
}

/** removeTree for synchronous teardowns (an `exit` handler, Playwright's global teardown): the same policy. */
export function removeTreeSync(dir: string, opts: RemoveTreeOptions<void> = {}): void {
  const rm = opts.rm ?? ((d: string) => fs.rmSync(d, { recursive: true, force: true }));
  const sleep = opts.sleep ?? ((ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
  const now = opts.now ?? Date.now;
  const start = now();
  for (let attempt = 0; ; attempt++) {
    try {
      return rm(dir);
    } catch (err) {
      const wait = removeTreeRetryWait((err as NodeJS.ErrnoException).code, attempt, now() - start, opts.platform);
      if (wait === null) throw err;
      sleep(wait);
    }
  }
}

/** The python that runs the agent client in tests: HALUGRAPH_TEST_PYTHON, else python3 (Windows: python). */
export function pythonCommand(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  return env.HALUGRAPH_TEST_PYTHON || (platform === 'win32' ? 'python' : 'python3');
}
