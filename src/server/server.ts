/**
 * startServer — composition of the vibegraph server for one project (spec §5.2–§5.5):
 *
 *   1. canonical root; git must be installed (StartupError with an install hint)
 *   2. under a per-project start lock (a temp-dir file, so two starts never race):
 *      initialize the folder when it has no `.vg` (init.ts), then detectRunningInstance →
 *      a live server → AlreadyRunningError (url, pid); leftovers of a dead one are removed
 *   3. ProjectStore, CompileManager.load() (interrupted compiles → failed), AgentBridge, HeadTracker
 *   4. listen on TCP (port, +1 … +20 when busy unless explicit; 0 = ephemeral), then on the unix socket
 *      (`chooseSocketPath`; any failure → TCP only, `socket: null`), WebSocket hub on the TCP server
 *   5. wire broadcasts: bridge → state / notification, compiles → compile + state, store → files /
 *      saved (+ HEAD refresh), watcher → files (+ `.vg` refresh), HEAD → state
 *   6. start the watcher, then write `util/instance.json` + the registry entry (after listening — the
 *      liveness probe of a second start needs a server that answers)
 *
 * `close()` (idempotent, < 3 s): shutdown events to blocked waiters, stop the watcher and the WebSocket
 * hub, close both servers (idle connections at once, busy ones forced after 1.5 s), remove
 * instance.json / socket / registry entry. SIGINT / SIGTERM handling lives in cli.ts.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { SaveResponse } from '../shared/api';
import type { CompileRecord, FileChange, NotificationEntry, ProjectInfo, VgFile } from '../shared/types';
import { VIBEGRAPH_VERSION } from '../shared/version';
import { AgentBridge } from './bridge';
import { CompileManager } from './compiles';
import { sha1 } from './fsutil';
import { Git, type GitOptions } from './git';
import { createApp } from './http';
import { initProject, isProject, type InitResult } from './init';
import { chooseSocketPath, detectRunningInstance, readInstance, register, removeInstance, unregister, writeInstance, type InstanceInfo } from './instance';
import { openBrowser } from './open';
import { canonicalRoot, findUiDir, isStoreError } from './paths';
import type { SecurityOptions } from './security';
import { HeadTracker } from './state';
import { ProjectStore } from './store';
import { watchProject, type ProjectWatcher } from './watcher';
import { attachWebSocket, type WsHub } from './ws';

export const DEFAULT_PORT = 4747;
export const DEFAULT_HOST = '127.0.0.1';
/** A busy default port is retried up to this many times (port + 1 … port + 20). */
export const PORT_ATTEMPTS = 20;
/** close() forces busy connections shut after this long (the whole close must stay under 3 s). */
const FORCE_CLOSE_MS = 1500;
/** Waiting for another start of the same project gives up (and breaks its lock) after this long. */
const START_LOCK_TIMEOUT_MS = 20_000;
const WATCHER_READY_TIMEOUT_MS = 10_000;

export interface StartOptions {
  /** Project folder (created and initialized when it has no `.vg`). */
  root: string;
  /** TCP port (default 4747; 0 = ephemeral). */
  port?: number;
  /** Listen host (default 127.0.0.1). */
  host?: string;
  /** Do not try port + 1 … + 20 when the port is busy. */
  explicitPort?: boolean;
  /** UI build folder: undefined → findUiDir() (env / dist/ui), a string → that folder, null → none. */
  uiDir?: string | null;
  /** Open the browser once listening. */
  open?: boolean;
  /** Used when initializing. */
  name?: string;
  description?: string;
  /** Extra accepted Origins (e.g. the Vite dev server). */
  allowOrigins?: string[];
  /** Listen on the unix socket too (default true; never on Windows). */
  socket?: boolean;
  /** Git wrapper options (tests: a deterministic environment). */
  git?: GitOptions;
  /** Warnings that do not stop the server (default: ignored). */
  log?: (line: string) => void;
}

export interface RunningServer {
  root: string;
  /** Base URL, e.g. http://127.0.0.1:4747/ */
  url: string;
  /** Unix socket path, or null (TCP only). */
  socket: string | null;
  /** ProjectInfo at the time of the call. */
  info(): ProjectInfo;
  /** Result of initializing the folder, or null when it already was a project. */
  initialized: InitResult | null;
  /** The UI build being served, or null ("UI not built" page). */
  uiDir: string | null;
  bridge: AgentBridge;
  store: ProjectStore;
  compiles: CompileManager;
  /** Resolves once the server has fully stopped (close() or POST /api/shutdown). */
  closed: Promise<void>;
  close(): Promise<void>;
}

/** Another server already runs for this project (CLI exit code 3). */
export class AlreadyRunningError extends Error {
  readonly root: string;
  readonly url: string;
  readonly pid: number;

  constructor(root: string, url: string, pid: number) {
    super(`vibegraph: already running for ${root} at ${url} (pid ${pid})`);
    this.name = 'AlreadyRunningError';
    this.root = root;
    this.url = url;
    this.pid = pid;
  }
}

/** The server cannot start (CLI exit code 1); `hint` says what to do. */
export class StartupError extends Error {
  readonly hint?: string;

  constructor(message: string, hint?: string) {
    super(message);
    this.name = 'StartupError';
    if (hint !== undefined) this.hint = hint;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * `promise`, but settled after at most `ms` (then resolved with undefined). The timer is cleared as soon
 * as the promise settles — a plain `Promise.race([p, sleep(ms)])` would keep the process alive for `ms`.
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((r) => {
    timer = setTimeout(() => r(undefined), ms);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Serialize startups of the same project (across processes): an exclusive lock file in the temp dir
 * holding the pid. A lock of a dead process, or one older than the timeout, is broken.
 */
async function withStartLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const lock = path.join(os.tmpdir(), `vibegraph-${sha1(root).slice(0, 12)}.starting.lock`);
  const deadline = Date.now() + START_LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      await fsp.writeFile(lock, String(process.pid), { flag: 'wx' });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const holder = Number((await fsp.readFile(lock, 'utf8').catch(() => '')).trim());
      if (!pidAlive(holder) || Date.now() > deadline) await fsp.rm(lock, { force: true });
      else await sleep(50);
    }
  }
  try {
    return await fn();
  } finally {
    await fsp.rm(lock, { force: true });
  }
}

/** Host as it appears in a URL (IPv6 bracketed; wildcard binds are reached via loopback). */
function urlHost(host: string): string {
  if (host === '0.0.0.0' || host === '') return '127.0.0.1';
  if (host === '::' || host === '[::]') return '[::1]';
  return net.isIPv6(host) ? `[${host}]` : host;
}

function listenTcp(server: http.Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen({ port, host });
  });
}

/** Listen on `port`, or the next free one up to +20 unless `explicit` (or port 0). */
async function listenWithRetry(server: http.Server, port: number, host: string, explicit: boolean): Promise<number> {
  const attempts = explicit || port === 0 ? 0 : PORT_ATTEMPTS;
  for (let i = 0; ; i++) {
    const candidate = port + i;
    try {
      await listenTcp(server, candidate, host);
      return (server.address() as net.AddressInfo).port;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EADDRINUSE' && i < attempts && candidate < 65535) continue;
      if (code === 'EADDRINUSE') {
        const range = attempts ? `ports ${port}–${candidate} are` : `port ${port} is`;
        throw new StartupError(`${range} already in use on ${host}`, `Start vibegraph with another port: --port <n> (or --port 0 for any free port).`);
      }
      if (code === 'EACCES') throw new StartupError(`not allowed to listen on port ${candidate}`, 'Use a port above 1024: --port 4747.');
      if (code === 'EADDRNOTAVAIL' || code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
        throw new StartupError(`cannot listen on host ${JSON.stringify(host)} (${code})`, 'Use --host 127.0.0.1 (the default) or an address of this machine.');
      }
      throw err;
    }
  }
}

/** Is something accepting connections on this unix socket path? */
function socketAnswers(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const conn = net.connect(socketPath);
    const done = (alive: boolean) => {
      conn.destroy();
      resolve(alive);
    };
    conn.once('connect', () => done(true));
    conn.once('error', () => done(false));
    conn.setTimeout(500, () => done(false));
  });
}

/** Listen on the unix socket; null (TCP only) on any problem. */
async function listenSocket(server: http.Server, socketPath: string, log: (line: string) => void): Promise<string | null> {
  if (process.platform === 'win32') return null;
  try {
    await fsp.mkdir(path.dirname(socketPath), { recursive: true });
    if (fs.existsSync(socketPath)) {
      if (await socketAnswers(socketPath)) {
        log(`vibegraph: ${socketPath} is in use by another process — the agent will connect over TCP`);
        return null;
      }
      await fsp.rm(socketPath, { force: true });
    }
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
    await fsp.chmod(socketPath, 0o600).catch(() => undefined);
    return socketPath;
  } catch (err) {
    log(`vibegraph: cannot listen on ${socketPath} (${(err as Error).message}) — the agent will connect over TCP`);
    return null;
  }
}

function closeHttpServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
    server.closeIdleConnections();
  });
}

/** Start the vibegraph server for a project. See the module header for the steps. */
export async function startServer(opts: StartOptions): Promise<RunningServer> {
  const log = opts.log ?? (() => undefined);
  const root = canonicalRoot(opts.root);
  const host = opts.host ?? DEFAULT_HOST;
  const git = new Git(root, opts.git);
  if (!(await git.isAvailable())) {
    throw new StartupError('git is not installed (or not on PATH)', 'vibegraph commits every save with git. Install git (https://git-scm.com/downloads) and start vibegraph again.');
  }
  const st = await fsp.stat(root).catch(() => null);
  if (st && !st.isDirectory()) throw new StartupError(`${root} is not a folder`, 'Give vibegraph a folder path (it is created when missing).');

  return withStartLock(root, async () => {
    let initialized: InitResult | null = null;
    try {
      if (!(await isProject(root))) initialized = await initProject(root, { name: opts.name, description: opts.description, git: opts.git });
    } catch (err) {
      if (isStoreError(err)) throw new StartupError(err.message, err.hint);
      throw err;
    }
    const { running } = await detectRunningInstance(root);
    if (running) throw new AlreadyRunningError(root, running.url, running.pid);
    return launch({ ...opts, root, host, log }, git, initialized);
  });
}

async function launch(opts: StartOptions & { root: string; host: string; log: (line: string) => void }, git: Git, initialized: InitResult | null): Promise<RunningServer> {
  const { root, host, log } = opts;
  const store = new ProjectStore(root);
  const compiles = new CompileManager(root, store, git);
  await compiles.load();
  const head = new HeadTracker(git);
  await head.refresh();
  let vg: VgFile = await store.readVg();
  const bridge = new AgentBridge({ root });

  let port: number | null = null;
  let url = '';
  let socket: string | null = null;
  const info = (): ProjectInfo => ({ root, vg, version: VIBEGRAPH_VERSION, url, previewBaseUrl: `${url}preview/`, socket, pid: process.pid });
  const security: SecurityOptions = { host, port: () => port, allowOrigins: opts.allowOrigins ?? [] };

  let requestShutdown: () => void = () => undefined;
  const uiDir = opts.uiDir === null ? null : findUiDir(opts.uiDir ?? undefined);
  const app = createApp({
    root,
    store,
    git,
    compiles,
    bridge,
    info,
    uiDir,
    onShutdown: () => requestShutdown(),
    head,
    security,
  });

  const tcp = http.createServer(app);
  const unix = http.createServer(app);
  for (const s of [tcp, unix]) s.on('clientError', (_err, sock) => sock.destroy());
  const hub: WsHub = attachWebSocket(tcp, { getState: () => ({ project: info(), ...bridge.getState(), compiles: compiles.list(), head: head.get() }), security });
  let watcher: ProjectWatcher | null = null;

  /** Stop everything started so far (used by close() and by a failed start). */
  const teardown = async (): Promise<void> => {
    const force = setTimeout(() => {
      tcp.closeAllConnections();
      unix.closeAllConnections();
    }, FORCE_CLOSE_MS);
    force.unref();
    bridge.shutdown(); // blocked waits answer with shutdown events before the servers close
    await Promise.all([watcher?.close().catch(() => undefined), hub.close()]);
    await Promise.all([closeHttpServer(tcp), closeHttpServer(unix)]);
    clearTimeout(force);
    bridge.dispose();
  };

  try {
    port = await listenWithRetry(tcp, opts.port ?? DEFAULT_PORT, host, opts.explicitPort ?? false);
    url = `http://${urlHost(host)}:${port}/`;
    if (opts.socket !== false) socket = await listenSocket(unix, chooseSocketPath(root), log);

    const refreshVg = (): void => {
      store
        .readVg()
        .then((next) => {
          vg = next;
          hub.scheduleState();
        })
        .catch(() => undefined);
    };
    const onFiles = (changes: FileChange[]): void => {
      hub.broadcast({ type: 'files', changes });
      if (changes.some((c) => c.kind === 'project')) refreshVg();
    };
    bridge.on('change', () => hub.scheduleState());
    bridge.on('notification', (notification: NotificationEntry) => hub.broadcast({ type: 'notification', notification }));
    compiles.on('change', (compile: CompileRecord) => {
      hub.broadcast({ type: 'compile', compile });
      hub.scheduleState();
    });
    head.on('change', () => hub.scheduleState());
    store.on('files', onFiles);
    store.on('saved', (res: SaveResponse) => {
      hub.broadcast({ type: 'saved', commit: res.commit, message: res.message });
      refreshVg();
      void head.refresh();
    });

    watcher = watchProject(
      root,
      store,
      (changes) => {
        onFiles(changes);
        void head.refresh(); // an external commit / checkout usually changes files too
      },
      { onError: (err) => log(`vibegraph: file watcher error: ${err.message}`) },
    );
    await withTimeout(watcher.ready, WATCHER_READY_TIMEOUT_MS);

    const instance: InstanceInfo = { pid: process.pid, root, url, host, port, socket, version: VIBEGRAPH_VERSION, startedAt: new Date().toISOString() };
    await writeInstance(instance);
    await register(instance);
  } catch (err) {
    await teardown();
    await removeInstance(root).catch(() => undefined);
    throw err;
  }
  bridge.log({ source: 'server', text: `vibegraph ${VIBEGRAPH_VERSION} started at ${url}` });

  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => (resolveClosed = r));
  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      await teardown();
      // only remove what is ours (same pid AND url — tests run several servers in one process)
      const current = await readInstance(root);
      if (!current || (current.pid === process.pid && current.url === url)) await removeInstance(root);
      else if (socket) await fsp.rm(socket, { force: true }).catch(() => undefined);
      await unregister(root, process.pid);
      resolveClosed();
    })();
    return closing;
  };
  requestShutdown = () => void close();

  if (opts.open) openBrowser(url);

  return { root, url, socket, info, initialized, uiDir, bridge, store, compiles, closed, close };
}
