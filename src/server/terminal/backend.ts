/**
 * PTY backend loader (spec §11 "PTY backend"). Tried in order, lazily (nothing is imported statically,
 * so a missing or broken native module never stops the server):
 *
 *   1. `@lydell/node-pty` (1.2.0-beta.15, an optionalDependency: prebuilt per-platform binaries, ConPTY on
 *      Windows) — resolved with `createRequire(import.meta.url)`: from the sources that finds the repo's
 *      node_modules; from the esbuild bundle (`dist/server/cli.mjs`) it finds `dist/server/node_modules/`
 *      first (scripts/build.mjs ships the package and all six platform packages there), then the
 *      node_modules folders above it.
 *   2. `node-pty` (the upstream package, when the user installed it).
 *   3. The stdlib python pty helper (pyhelper.ts) — Linux / macOS only, when `python3` imports `pty`.
 *   4. Unavailable, with the reason of every attempt (ProjectInfo.terminal.reason; the UI then offers
 *      the manual instructions).
 *
 * Every backend is wrapped into the same small `PtyProcess` interface: bytes out (Buffers), bytes or
 * strings in, `pid` read lazily (node-pty 1.2-beta reports 0 right after spawn), exit as
 * `{ exitCode, signal name }`. node-pty's `kill()` takes no signal on Windows (it ends the console tree).
 *
 * Input back-pressure (`pendingInput`, used by routes.ts to pause a flooding WebSocket): the bytes accepted
 * but not yet taken by the OS. node-pty on POSIX queues writes itself and, while the kernel's PTY buffer is
 * full (a raw-mode program that is not reading — measured with `stty raw; sleep`), retries with
 * `setImmediate`: a busy loop at 100 % CPU until the program reads. `patchUnixWriteStream` replaces that
 * retry on each instance with a timer backing off 1 → 64 ms (the exact 1.2.0-beta.15 internals are checked;
 * an unknown shape is left alone — backend.test.ts fails then, so an upgrade is a conscious decision).
 * On Windows the input pipe gets an 'error' listener: node-pty has none, and a write still pending when
 * the pseudo console closes fails with EOF — an uncaught exception that ended the server (measured).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import type { TerminalAvailability } from '../../shared/types';
import { pythonPtyBackend } from './pyhelper';

export interface PtySpawnOptions {
  cols: number;
  rows: number;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface PtyExit {
  exitCode: number | null;
  /** Signal name (e.g. "SIGHUP") when the process was killed by one. */
  signal: string | null;
}

/** One running pseudo-terminal (see the module header). */
export interface PtyProcess {
  /** The shell's pid; 0 while unknown (right after spawn). */
  readonly pid: number;
  onData(cb: (data: Buffer) => void): void;
  /** Called once with the exit — also when registered after it (then asynchronously). */
  onExit(cb: (e: PtyExit) => void): void;
  write(data: Buffer | string): void;
  resize(cols: number, rows: number): void;
  /** POSIX: send the signal to the shell (default SIGHUP). Windows: end the console tree. */
  kill(signal?: string): void;
  pause(): void;
  resume(): void;
  /** Input bytes accepted but not yet taken by the OS (see the module header); 0 when unknown. */
  readonly pendingInput?: number;
  /** Release the backend's own resources (after the tree was killed). */
  destroy?(): void;
  /**
   * Windows: the pids attached to the session's pseudo console (node-pty's console-list helper); [] when
   * unknown. sessions.ts ends them BEFORE it closes the console (see `windowsConsoleProcesses`).
   */
  consoleProcesses?(): Promise<number[]>;
}

export interface PtyBackend {
  /** "@lydell/node-pty", "node-pty" or "python-pty". */
  readonly name: string;
  spawn(file: string, args: readonly string[], opts: PtySpawnOptions): PtyProcess;
}

/** The node-pty modules tried, in order. */
export const NODE_PTY_MODULES = ['@lydell/node-pty', 'node-pty'] as const;

/** The subset of node-pty's API used here. */
interface NodePtyModule {
  spawn(file: string, args: string[], opts: Record<string, unknown>): NodePtyProcess;
}
interface NodePtyProcess {
  readonly pid: number;
  onData(cb: (d: string | Buffer) => void): unknown;
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): unknown;
  write(data: string | Buffer): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  pause(): void;
  resume(): void;
}

interface UnixWriteStream {
  _fd: number;
  _writeQueue: { buffer: Buffer; offset: number }[];
  _processWriteQueue(): void;
  dispose(): void;
}

function isUnixWriteStream(ws: unknown): ws is UnixWriteStream {
  const w = ws as Partial<UnixWriteStream> | null | undefined;
  return !!w && typeof w._fd === 'number' && Array.isArray(w._writeQueue) && typeof w._processWriteQueue === 'function' && typeof w.dispose === 'function';
}

/**
 * Make node-pty's POSIX write queue back off on EAGAIN (see the module header) and count its bytes
 * (`hlgPendingBytes()`). false (nothing changed) for any other shape. Other write errors (EIO / EBADF: the
 * PTY closed) drop the queue quietly instead of logging.
 */
export function patchUnixWriteStream(ws: unknown, fsWrite: typeof fs.write = fs.write): boolean {
  if (!isUnixWriteStream(ws)) return false;
  let delay = 0;
  let timer: NodeJS.Timeout | null = null;
  let disposed = false;
  const dispose = ws.dispose.bind(ws);
  ws.dispose = () => {
    disposed = true;
    if (timer) clearTimeout(timer);
    timer = null;
    ws._writeQueue.length = 0;
    dispose();
  };
  const process = (): void => {
    timer = null;
    if (disposed || !ws._writeQueue.length) return;
    const task = ws._writeQueue[0];
    fsWrite(ws._fd, task.buffer, task.offset, (err: NodeJS.ErrnoException | null, written: number) => {
      if (disposed) return;
      if (err) {
        if (err.code === 'EAGAIN') {
          delay = Math.min(delay ? delay * 2 : 1, 64);
          timer = setTimeout(process, delay);
          return;
        }
        ws._writeQueue.length = 0;
        return;
      }
      delay = 0;
      task.offset += written;
      if (task.offset >= task.buffer.byteLength) ws._writeQueue.shift();
      process();
    });
  };
  ws._processWriteQueue = process;
  (ws as UnixWriteStream & { hlgPendingBytes(): number }).hlgPendingBytes = () => ws._writeQueue.reduce((n, t) => n + t.buffer.byteLength - t.offset, 0);
  return true;
}

/** Bytes node-pty holds for the PTY's input (POSIX: the patched write queue; Windows: the input pipe). */
function nodePtyPendingInput(p: unknown): number {
  const t = p as { _writeStream?: { hlgPendingBytes?: () => number }; _agent?: { inSocket?: { writableLength?: number } } };
  const ws = t._writeStream;
  if (ws && typeof ws.hlgPendingBytes === 'function') return ws.hlgPendingBytes();
  const len = t._agent?.inSocket?.writableLength;
  return typeof len === 'number' ? len : 0;
}

/**
 * Run `fn` with an empty `process.execArgv`. node-pty (Windows) forks its console-list helper with this
 * process's execArgv — a dev / test server's `--import tsx` and preloads (e2e/parent-watch.mjs): the
 * helper then takes seconds and, still running when the server is done, held its exit for the CLI's 2 s
 * (measured). The helper is plain CommonJS and needs none of it. node-pty forks synchronously inside the
 * call, so the empty execArgv is in place only for that call.
 */
export function withoutExecArgv<T>(fn: () => T): T {
  const saved = process.execArgv;
  try {
    process.execArgv = [];
    return fn();
  } finally {
    process.execArgv = saved;
  }
}

/**
 * Windows: the pids attached to a node-pty session's pseudo console, from node-pty's own console-list
 * helper (`_agent._getConsoleProcessList`: a forked process that attaches to the console and asks it);
 * [] when node-pty's shape differs, the helper fails, or it takes longer than `timeoutMs`.
 *
 * Why: node-pty's kill() starts that helper and closes the console AT ONCE, so the helper often attaches
 * too late and gets nothing — then only the console's close event ends the processes, and MSYS can hang in
 * it: a bash killed mid-fork leaves the fork child waiting forever for its parent (measured: a stuck
 * `bash.exe --login -i` holding its pseudo console, about once per test run). Listing first and ending the
 * listed processes at once (TerminateProcess) leaves nothing half-done.
 */
export function windowsConsoleProcesses(p: unknown, timeoutMs = 1000): Promise<number[]> {
  const agent = (p as { _agent?: { _getConsoleProcessList?: () => Promise<unknown> } } | null)?._agent;
  if (!agent || typeof agent._getConsoleProcessList !== 'function') return Promise.resolve([]);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve([]), timeoutMs);
    timer.unref();
    let list: Promise<unknown>;
    try {
      list = withoutExecArgv(() => agent._getConsoleProcessList!());
    } catch {
      clearTimeout(timer);
      return resolve([]);
    }
    Promise.resolve(list).then(
      (l) => {
        clearTimeout(timer);
        resolve(Array.isArray(l) ? l.filter((n): n is number => Number.isInteger(n) && n > 0) : []);
      },
      () => {
        clearTimeout(timer);
        resolve([]);
      },
    );
  });
}

/** "SIGHUP" for 1 etc. (null for 0 / unknown numbers). */
export function signalName(signal: number | undefined | null): string | null {
  if (!signal) return null;
  for (const [name, n] of Object.entries(os.constants.signals)) if (n === signal) return name;
  return String(signal);
}

/** Wrap a loaded node-pty module (`name` for ProjectInfo). */
export function nodePtyBackend(mod: NodePtyModule, name: string, platform: NodeJS.Platform = process.platform): PtyBackend {
  return {
    name,
    spawn(file, args, opts) {
      const p = mod.spawn(file, [...args], { name: 'xterm-256color', cols: opts.cols, rows: opts.rows, cwd: opts.cwd, env: opts.env });
      if (platform !== 'win32') patchUnixWriteStream((p as unknown as { _writeStream?: unknown })._writeStream);
      // Windows: node-pty's input pipe has no 'error' listener — a write pending when the console closes
      // (a paste still queued while the tab is closed) fails with EOF and would crash the server (measured)
      else (p as unknown as { _agent?: { inSocket?: { on?: (e: string, f: () => void) => void } } })._agent?.inSocket?.on?.('error', () => undefined);
      // node-pty takes strings: input frames are decoded as a stream (a character split across frames survives)
      const input = new StringDecoder('utf8');
      // one subscription; a callback registered after the exit still gets it
      let exit: PtyExit | null = null;
      const exitCbs: ((e: PtyExit) => void)[] = [];
      p.onExit((e) => {
        exit = { exitCode: typeof e.exitCode === 'number' ? e.exitCode : null, signal: signalName(e.signal) };
        for (const cb of exitCbs.splice(0)) cb(exit);
      });
      return {
        get pid() {
          return p.pid || 0;
        },
        onData: (cb) => void p.onData((d) => cb(typeof d === 'string' ? Buffer.from(d, 'utf8') : d)),
        onExit: (cb) => {
          if (exit) {
            const e = exit;
            queueMicrotask(() => cb(e));
          } else exitCbs.push(cb);
        },
        write: (data) => {
          const text = typeof data === 'string' ? data : input.write(data);
          if (text) p.write(text);
        },
        resize: (cols, rows) => {
          try {
            p.resize(cols, rows);
          } catch {
            // the pty already closed
          }
        },
        kill: (signal) => {
          try {
            if (platform === 'win32') withoutExecArgv(() => p.kill()); // it forks the console-list helper
            else p.kill(signal ?? 'SIGHUP');
          } catch {
            // already gone
          }
        },
        pause: () => p.pause(),
        resume: () => p.resume(),
        get pendingInput() {
          return nodePtyPendingInput(p);
        },
        ...(platform === 'win32' ? { consoleProcesses: () => windowsConsoleProcesses(p) } : {}),
      };
    },
  };
}

export interface LoadBackendOptions {
  /** Module loader (tests inject failures); default createRequire(import.meta.url). */
  require?: (id: string) => unknown;
  platform?: NodeJS.Platform;
  /** Python used for the helper (default `python3`); null = never try the helper. */
  python?: string | null;
  /** Probe whether `python` can run the helper (tests); default: spawn it with `import pty, …`. */
  probePython?: (python: string) => Promise<string | null>;
}

export interface LoadedBackend {
  backend: PtyBackend | null;
  availability: TerminalAvailability;
}

function firstLine(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.split('\n').find((l) => l.trim())?.trim() ?? 'failed';
}

/** null when `python` can run the helper, else why not. Never rejects; gives up after 5 s. */
export function probePython(python: string): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (why: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(why);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(python, ['-c', 'import pty, termios, fcntl, select, struct, json, signal'], { stdio: 'ignore', windowsHide: true });
    } catch (err) {
      resolve(`${python}: ${firstLine(err)}`);
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done(`${python} did not answer within 5 s`);
    }, 5000);
    timer.unref();
    child.on('error', (err) => done(`${python}: ${(err as NodeJS.ErrnoException).code === 'ENOENT' ? 'not found' : firstLine(err)}`));
    child.on('exit', (code) => done(code === 0 ? null : `${python} cannot import the pty module (exit ${code})`));
  });
}

/** Load the first working backend (see the module header). Never rejects. */
export async function loadPtyBackend(opts: LoadBackendOptions = {}): Promise<LoadedBackend> {
  const platform = opts.platform ?? process.platform;
  const load = opts.require ?? createRequire(import.meta.url);
  const reasons: string[] = [];
  for (const name of NODE_PTY_MODULES) {
    try {
      const mod = load(name) as Partial<NodePtyModule> | null;
      if (!mod || typeof mod.spawn !== 'function') throw new Error('it has no spawn()');
      return { backend: nodePtyBackend(mod as NodePtyModule, name, platform), availability: { available: true, backend: name } };
    } catch (err) {
      reasons.push(`${name}: ${firstLine(err)}`);
    }
  }
  const python = opts.python === undefined ? 'python3' : opts.python;
  if (platform === 'win32') reasons.push('python pty helper: not available on Windows');
  else if (python === null) reasons.push('python pty helper: disabled');
  else {
    const why = await (opts.probePython ?? probePython)(python);
    if (why === null) return { backend: pythonPtyBackend(python), availability: { available: true, backend: 'python-pty' } };
    reasons.push(`python pty helper: ${why}`);
  }
  return { backend: null, availability: { available: false, reason: `no terminal backend could be loaded (${reasons.join('; ')})` } };
}
