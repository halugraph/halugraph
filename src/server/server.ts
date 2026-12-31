/**
 * startServer — composition of the halugraph server for one project (spec §5.2–§5.5):
 *
 *   1. canonical root; git must be installed (StartupError with an install hint)
 *   2. under a per-project start lock (a temp-dir file, so two starts never race):
 *      initialize the folder when it has no `.hlg` (init.ts), then detectRunningInstance →
 *      a live server → AlreadyRunningError (url, pid); leftovers of a dead one are removed
 *   3. *(plugins)* Claude Code's personal files into the repository's info/exclude (`Git.ensurePersonalExcludes`,
 *      once; a failure is only logged), ProjectStore, CompileManager.load() (interrupted compiles → failed),
 *      AgentBridge, HeadTracker
 *   4. listen on TCP (port, +1 … +20 when busy unless explicit; 0 = ephemeral; every listen goes through
 *      `claimTcp`: busy = something answers there — Windows would let us shadow a wildcard listener —,
 *      Windows' reserved port ranges skipped), then the PREVIEW
 *      listener (same host, its own port = its own origin, so generated apps cannot call the API:
 *      `previewPort` when given, else the first free port after the main one, ephemeral with port 0),
 *      then the agent socket (`chooseSocketPath`: a unix socket, on Windows a named pipe; any failure →
 *      TCP only, `socket: null`), WebSocket hub
 *      on the main TCP server
 *   4b. terminals (M5, spec §11): `prepareTerminals` (off with --no-terminal or a non-loopback host without
 *      --allow-remote-terminal, else the PTY backend loader), a TerminalManager, a per-launch token; the
 *      `/ws/terminal/<id>` upgrade handler on the main TCP server only
 *   4c. *(M6, spec §6.5)* the MCP endpoint (`/mcp` upgrades, mcp/endpoint.ts) on the main TCP server and
 *      the agent socket / named pipe — never the preview listener — over the same AgentOps as the HTTP
 *      routes
 *   5. wire broadcasts: bridge → state / notification, compiles → compile + state (a deleted compile →
 *      state), store → files /
 *      saved (+ HEAD refresh), watcher → files (+ `.hlg` refresh), HEAD → state, the asset listing
 *      (uploads, cleanups; the watcher's `assets/` events → a re-read) → state (`ServerState.assets`),
 *      terminal sessions → state (`ServerState.terminals`), *(tracked prompts, spec §6.7)* the stored conversation → state
 *      (`ServerState.conversation`; loaded before the bridge, which only gives it entries; `close()` writes its queue); *(M6)* the same file / compile / asset / `.hlg`
 *      changes → MCP resource notifications, server log lines → MCP `notifications/message`
 *   6. start the watcher, then write `util/instance.json` + the registry entry (after listening — the
 *      liveness probe of a second start needs a server that answers)
 *
 * *(M7)* Push / pull (`GitRemoteService`, gitRoutes.ts; stopped by `close()`), `GET /api/activity` (agent activity
 * from HTTP and MCP, terminal I/O, compiles, `/ws` clients) and **hosted mode** (`StartOptions.hosted`, spec
 * §13.1): `ProjectInfo.hosted`, the public `previewBaseUrl` (the UI resolves compile events against it) and
 * *(Preview access, §13.7)* `hosted.localPreviewBaseUrl` = this preview listener, `http://127.0.0.1:<previewPort>/preview/`
 * (set here only, after listening; the agent texts name it and the API origin's `/preview` redirect goes there — the
 * public preview URL opens only in the artist's signed-in browser), *(Agent texts, §13.7)* `hosted.playwrightVersion` = this
 * process's `HALUGRAPH_PLAYWRIGHT_VERSION` when it is x.y.z (`HostedStartOptions.env`, read once at start; the image's
 * Playwright, which the hello and compile texts name), the preview listener also admits requests whose Origin
 * is that public preview origin (a browser sends it with every module script and crossorigin stylesheet of a
 * build; the API never admits it), the preview 404 / index pages link to `hosted.publicUrl`, bundle pulls from
 * a loopback peer, and the Codex launch line with `--sandbox danger-full-access` unless
 * `codexSandbox: 'native'` (plus the device-auth hint while Codex has no login; *(OpenCode)* OpenCode's sign-in hint
 * instead of the local no-model hint while no model is set up — its line is the same as locally). Everything else —
 * `url`, instance.json, the agent socket, terminals, MCP — stays as locally. *(OpenCode)* In both modes the launcher
 * knows the project root (the no-opencode.json hint, the project's model setting; terminal/agents.ts).
 * *(auth: password)* `hosted.push: 'workspace'` (or `info.push`; `hostedPushMode`): no GitHub App — the git routes
 * are local mode's (add a remote, push / pull with the user's own credentials in the workspace, the sign-in hint
 * names a terminal tab) and `ProjectInfo.hosted.push` says `workspace`.
 * *(halugraph AI, spec §11.6, §13.17)* `hosted.ai` (the workspace's model, `opencode.json` and launcher script; checked
 * by `checkHosted`): the launcher offers OpenCode with halugraph AI while both files exist (terminal/agents.ts).
 *
 * *(installers, spec §5.1, §5.2, §14.5)* A folder that is not a project yet is never initialized inside an install folder or
 * inside `$HALUGRAPH_HOME` (`initRefusal`: a `StartupError` with code `init-refused`; an existing project there still
 * opens); instance.json carries `app` (`appDir()`, the folder this server's code runs from); a server started with
 * `idleStop` (`--desktop`) stops itself after 30 minutes without use (`desktop/idle.ts` over the values of
 * `GET /api/activity`, logging `idleStop`); `ProjectInfo.install` (local mode, a server whose
 * `app` is an installed copy's version folder: `installInfoSource`, read once at the start and again by
 * `GET /api/project` / `GET /api/state`, so `info()` and the WebSocket states carry the last reading).
 *
 * `close()` (idempotent, < 3 s): shutdown events to blocked waiters (HTTP and *(M6)* MCP — the MCP sessions
 * answer what is in flight, then their sockets end, ≤ 2 s), stop the watcher, the WebSocket
 * hub, every terminal's process tree (≤ ~2.2 s) and running seed copies (`CompileManager.close()`), close all three servers (idle connections at once, busy ones forced after 1.5 s), remove
 * instance.json / socket / registry entry. SIGINT / SIGTERM handling lives in cli.ts.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { AgentFilesInfo, SaveResponse } from '../shared/api';
import type { AttoListResponse } from '../shared/atto/contract';
import type { AssetInfo, CompileRecord, FileChange, HostedInfo, LogEntry, NotificationEntry, ProjectInfo, HlgFile } from '../shared/types';
import { DESKTOP_TEXT } from '../shared/desktop';
import { isAiLocalNamed, isAiModel, isAiModelList } from '../shared/halugraphAi';
import { isOfferedAi, OFFERED_AIS, type OfferedAi } from '../shared/offeredAgents';
import { HALUGRAPH_VERSION } from '../shared/version';
import { DEFAULT_MAX_ATTACHMENT_BYTES } from './assets';
import { AttoIndex } from './atto';
import { AgentActivity } from './activity';
import { AgentBridge } from './bridge';
import { CompileManager } from './compiles';
import { ConversationStore } from './conversation';
import { activityReading, startIdleStop, type IdleStop } from './desktop/idle';
import { appDir, initRefusal } from './desktop/install';
import { sha1 } from './fsutil';
import { Git, type GitOptions } from './git';
import { GitRemoteService } from './gitRoutes';
import { createAgentOps, createApp, installInfoSource, type AgentCompileGate } from './http';
import { initProject, isProject, type InitResult } from './init';
import { chooseSocketPath, detectRunningInstance, readInstance, register, removeInstance, unregister, writeInstance, type InstanceInfo } from './instance';
import { isPlaywrightVersion } from './instructions';
import { createMcpHub, type McpHub } from './mcp/endpoint';
import { openBrowser } from './open';
import { canonicalRoot, findUiDir, isStoreError } from './paths';
import { deniedPortProblem, isPipePath, reservedPort, rootKey } from './platform';
import { createPreviewApp } from './preview';
import type { SecurityOptions } from './security';
import type { SeedCopyOptions } from './seedCopy';
import { HeadTracker, UncommittedTracker, buildServerState } from './state';
import { ProjectStore } from './store';
import { pollingFilesystem, watchProject, type ProjectWatcher } from './watcher';
import { CODEX_HOSTED_SANDBOX_ARGS, agentLauncher, type HalugraphAiDeps } from './terminal/agents';
import { prepareTerminals, type TerminalConfig } from './terminal/config';
import { attachTerminalWebSocket, type TerminalAccess, type TerminalRoutePlugin, type TerminalWs } from './terminal/routes';
import { TerminalManager } from './terminal/sessions';
import { createTerminalToken } from './terminal/token';
import { attachWebSocket, type WsHub } from './ws';
import { say, siteNames } from './siteWords';

export const DEFAULT_PORT = 4747;
export const DEFAULT_HOST = '127.0.0.1';
/** A busy default port is retried up to this many times (port + 1 … port + 20). */
export const PORT_ATTEMPTS = 20;
/** close() forces busy connections shut after this long (the whole close must stay under 3 s). */
const FORCE_CLOSE_MS = 1500;
/** Waiting for another start of the same project gives up (and breaks its lock) after this long. */
const START_LOCK_TIMEOUT_MS = 20_000;
const WATCHER_READY_TIMEOUT_MS = 10_000;

/** *(M7, spec §13.1)* What a project server inside a cloud workspace knows about its place in the cloud. */
export interface HostedStartOptions {
  /** Published as `ProjectInfo.hosted`. */
  info: HostedInfo;
  /** The project's public preview URL, e.g. "https://<preview-id>.<preview_domain>/preview/" (`ProjectInfo.previewBaseUrl`). */
  previewBaseUrl: string;
  /**
   * `none`: the Codex launch line adds `--sandbox danger-full-access` (the container is the sandbox, §13.4).
   * *(OpenCode)* OpenCode has no sandbox of its own: its line never changes (its permissions come from opencode.json).
   */
  codexSandbox: 'none' | 'native';
  /**
   * *(M7, auth: password, spec §13.8)* Where Push runs: `gateway` (the default; the GitHub App, the gateway serves
   * `/api/git/*`) or `workspace` (no GitHub App: this server serves remote / push / pull as in local mode with the
   * user's own credentials). Also read from `info.push`; the two must agree. Published as `hosted.push` = `workspace`
   * (absent for `gateway`).
   */
  push?: 'gateway' | 'workspace';
  /**
   * *(spec §13.7 Agent texts; tests)* The workspace's environment, read once at start (default `process.env`):
   * `HALUGRAPH_PLAYWRIGHT_VERSION` (the image's Playwright, `hostedPlaywrightVersion`) → `hosted.playwrightVersion`.
   */
  env?: NodeJS.ProcessEnv;
  /**
   * *(M7, zip; spec §11.6, §13.15 Agent files)* Reads the project's agent-files record (null: none) — the launcher's
   * `GET /api/agents/available` then carries `agentFiles`. Set by the supervisor's project-server entry
   * (src/cloud/workspace/projectServer.ts); a local server never has it.
   */
  agentFiles?: (root: string) => Promise<AgentFilesInfo | null>;
  /** *(M7, zip)* Removes the record (Hide this note: `POST /api/agents/agent-files/dismiss`). */
  dismissAgentFiles?: (root: string) => Promise<void>;
  /** *(auto start, spec §13.15 Agent files)* A pull changed these files: writes the record when agent files are among them. */
  pulledAgentFiles?: (root: string, paths: readonly string[]) => Promise<void>;
  /**
   * *(agent compiles, spec §5.6, §13.5)* The hosted disk gate of the agent's compile requests: called once per
   * `POST /api/compile/request` / MCP `compile_request` (after the turn checks, before anything is allocated or copied).
   * A refusal → that HTTP status with `{error, hint}` (507 while the volume is full / the host is low on disk); null →
   * allowed. A gate that throws / rejects counts as allowed (logged): the write then fails with ENOSPC as before. Never
   * called for the UI's `POST /api/compile` (the gateway gates that one). Set by the supervisor's project-server entry
   * (src/cloud/workspace/projectServer.ts); a local server never has it.
   */
  agentCompileGate?: AgentCompileGate;
  /**
   * *(halugraph AI, spec §11.6, §13.17)* The workspace's halugraph AI: the model and the two files its supervisor
   * wrote for this project (`ProjectServerSpec.ai` — absolute paths, `AI_MODEL_RE`; `models`: every model the files offer,
   * only where the site lists them; `local`: the local model, when they offer it). The launcher then offers OpenCode
   * with halugraph AI (`AgentCliInfo.halugraphAi`) while both files exist. Set by the supervisor's project-server entry
   * when the start options carry `ai` (src/cloud/workspace/projectServer.ts); a local server never has it.
   */
  ai?: HalugraphAiDeps;
  /**
   * *(brands, spec §13.18)* The AIs the site's brand offers, in its order: the launcher looks only for these and refuses to
   * start another (`AgentRoutesDeps.offer`). Absent: all; a local server never has it.
   */
  agents?: readonly OfferedAi[];
}

/**
 * *(M7, spec §13.7 Agent texts)* The workspace image's Playwright: `HALUGRAPH_PLAYWRIGHT_VERSION` when it is exactly
 * x.y.z (`isPlaywrightVersion`), else undefined — the hello and compile texts then say nothing about Playwright.
 */
export function hostedPlaywrightVersion(env: NodeJS.ProcessEnv): string | undefined {
  const v = env.HALUGRAPH_PLAYWRIGHT_VERSION;
  return isPlaywrightVersion(v) ? v : undefined;
}

const PUSH_MODES: readonly unknown[] = ['gateway', 'workspace'];

/** *(M7, auth: password)* The push mode of hosted options: `push`, else `info.push`, else `gateway` (checked by `checkHosted`). */
export function hostedPushMode(h: HostedStartOptions): 'gateway' | 'workspace' {
  return h.push ?? h.info.push ?? 'gateway';
}

/**
 * *(M7)* `ProjectInfo.hosted` of hosted options: the info as given, `push` = `workspace` only in that mode, without a
 * `localPreviewBaseUrl` (only this server knows its preview listener: `info()` adds it once listening), and
 * `playwrightVersion` from this server's environment only (spec §13.7 Agent texts; the supervisor's value is dropped).
 */
function publishedHostedInfo(h: HostedStartOptions): HostedInfo {
  const { push: _given, localPreviewBaseUrl: _notTheSupervisors, playwrightVersion: _notTheSupervisorsEither, ...given } = h.info;
  const playwrightVersion = hostedPlaywrightVersion(h.env ?? process.env);
  const info: HostedInfo = playwrightVersion ? { ...given, playwrightVersion } : given;
  return hostedPushMode(h) === 'workspace' ? { ...info, push: 'workspace' } : info;
}

export interface StartOptions {
  /** Project folder (created and initialized when it has no `.hlg`). */
  root: string;
  /** TCP port (default 4747; 0 = ephemeral). */
  port?: number;
  /** Listen host (default 127.0.0.1). */
  host?: string;
  /** Do not try port + 1 … + 20 when the port is busy. */
  explicitPort?: boolean;
  /**
   * Port of the preview listener (its own origin). Given → exactly that one (0 = ephemeral). Omitted →
   * the first free port after the main port (ephemeral when the main port is 0).
   */
  previewPort?: number;
  /** Watch files by polling: true forces it, false forces native events, undefined = auto (network / VM file systems poll). */
  poll?: boolean;
  /** UI build folder: undefined → findUiDir() (env / dist/ui), a string → that folder, null → none. */
  uiDir?: string | null;
  /** Open the browser once listening. */
  open?: boolean;
  /** Used when initializing. */
  name?: string;
  description?: string;
  /** Extra accepted Origins (e.g. the Vite dev server). */
  allowOrigins?: string[];
  /** Listen on the agent socket too — the unix socket, on Windows the named pipe (default true). */
  socket?: boolean;
  /** Git wrapper options (tests: a deterministic environment). */
  git?: GitOptions;
  /** Seed-copy options of the compile pipeline (tests: `beforeEntry` holds a copy; spec §5.6). */
  seedCopy?: Omit<SeedCopyOptions, 'signal'>;
  /** Per-file attachment upload limit in MB (default 50; `--max-attachment-mb`, spec §12). */
  maxAttachmentMb?: number;
  /** Warnings that do not stop the server (default: ignored). */
  log?: (line: string) => void;
  /**
   * *(M5, spec §11)* Terminals: `enabled` false = --no-terminal; `allowRemote` = --allow-remote-terminal
   * (terminals on a non-loopback --host); `load` injects the PTY backend loader (tests).
   */
  terminal?: TerminalConfig;
  /** *(M5)* Routes next to the terminals (default: the agent launcher, terminal/agents.ts `agentLauncher()`). */
  terminalPlugins?: readonly TerminalRoutePlugin[];
  /** *(M5)* Most concurrently running terminals (default 8). */
  maxTerminals?: number;
  /**
   * *(M6)* MCP endpoint tuning (tests): progress interval of blocking tools (default 15 s), line limit,
   * connections at once (default 64), the `initialize` deadline of a new connection (default 60 s).
   */
  mcp?: { progressIntervalMs?: number; maxLineBytes?: number; maxSessions?: number; initTimeoutMs?: number };
  /** *(M7)* Hosted mode (a project server in a cloud workspace, spec §13.1); omitted = local mode. */
  hosted?: HostedStartOptions;
  /**
   * *(installers, spec §5.1)* `$HALUGRAPH_HOME` for the refusal to initialize inside it (default the environment's;
   * `''` = not set, `~/.halugraph`).
   */
  halugraphHome?: string;
  /** *(installers, spec §5.2)* instance.json's `app` (default `appDir()`; null: none). */
  app?: string | null;
  /**
   * *(installers, spec §14.5)* The idle stop of a `--desktop` server: on when given (a terminal start never has one).
   * `now` and `timer` are injected in tests; `now` is also the clock of the agent activity it reads.
   */
  idleStop?: { now?: () => number; timer?: (fn: () => void, ms: number) => { cancel(): void }; checkMs?: number };
}

export interface RunningServer {
  root: string;
  /** Base URL, e.g. http://127.0.0.1:4747/ */
  url: string;
  /** Previews (their own origin), e.g. http://127.0.0.1:4748/preview/ */
  previewBaseUrl: string;
  /** Unix socket path (Windows: named pipe path), or null (TCP only). */
  socket: string | null;
  /** Why the file watcher polls (e.g. "--poll / HALUGRAPH_POLL", "the project is on a 9p file system"), or null (native events). */
  polling: string | null;
  /** ProjectInfo at the time of the call. */
  info(): ProjectInfo;
  /** Result of initializing the folder, or null when it already was a project. */
  initialized: InitResult | null;
  /** The UI build being served, or null ("UI not built" page). */
  uiDir: string | null;
  /** *(M5)* The terminal sessions (spec §11). */
  terminals: TerminalManager;
  /** *(M5)* Terminals are on although the host is not loopback (--allow-remote-terminal): the CLI warns. */
  remoteTerminals: boolean;
  bridge: AgentBridge;
  store: ProjectStore;
  compiles: CompileManager;
  /** *(M6)* The MCP endpoint (its open sessions). */
  mcp: McpHub;
  /** *(M7)* The TCP port of `url` and of the preview listener (the cloud supervisor proxies to both). */
  port: number;
  previewPort: number;
  /**
   * *(M7)* The terminal token of this start (spec §11.4) — for the in-process caller only (the cloud's project-server
   * runner hands it to the supervisor, which gives it to the gateway's page). Never in an API answer or a log line.
   */
  terminalToken: string;
  /** *(M7)* Push / pull (spec §13.8). */
  gitRemote: GitRemoteService;
  /** *(installers)* The idle stop (`StartOptions.idleStop`), else undefined. */
  idleStop?: IdleStop;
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
    super(`halugraph: already running for ${root} at ${url} (pid ${pid})`);
    this.name = 'AlreadyRunningError';
    this.root = root;
    this.url = url;
    this.pid = pid;
  }
}

/** The server cannot start (CLI exit code 1); `hint` says what to do. */
export class StartupError extends Error {
  readonly hint?: string;
  /** *(installers)* A machine-readable reason: `git-missing` (the desktop's Get Git link), `init-refused` (§5.1). */
  readonly code?: 'git-missing' | 'init-refused';

  constructor(message: string, hint?: string, code?: 'git-missing' | 'init-refused') {
    super(message);
    this.name = 'StartupError';
    if (hint !== undefined) this.hint = hint;
    if (code !== undefined) this.code = code;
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
  // rootKey: on Windows every letter case of one folder shares the lock (file names ignore case there)
  const lock = path.join(os.tmpdir(), `halugraph-${sha1(rootKey(root)).slice(0, 12)}.starting.lock`);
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

function unbracketHost(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

/** Where a listener on `host` is reached from this machine (a wildcard: through the loopback of each family it covers). */
function probeAddresses(host: string): string[] {
  if (host === '0.0.0.0' || host === '') return ['127.0.0.1'];
  if (host === '::' || host === '[::]') return ['127.0.0.1', '::1'];
  return [unbracketHost(host)];
}

/** Does something accept TCP connections on address:port right now? (A silent address counts as no.) */
function tcpAnswers(address: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const conn = net.connect({ host: address, port });
    const done = (answers: boolean) => {
      conn.destroy();
      resolve(answers);
    };
    conn.once('connect', () => done(true));
    conn.once('error', () => done(false));
    conn.setTimeout(500, () => done(false));
  });
}

function addressInUse(port: number, host: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`listen EADDRINUSE: address already in use ${host}:${port} (another program listens on it)`), { code: 'EADDRINUSE' });
}

/**
 * Listen on host:port — only when no other program already serves that port there. POSIX refuses such a
 * bind (EADDRINUSE). Windows does not: without SO_EXCLUSIVEADDRUSE (which Node never sets) a socket may
 * bind 127.0.0.1:P while another program's socket holds 0.0.0.0:P or [::]:P, and the connections to
 * 127.0.0.1 then silently go to the newcomer — halugraph would shadow that program (and its own preview
 * port could shadow one). So on win32 a port on which something answers counts as busy (EADDRINUSE).
 */
async function claimTcp(server: http.Server, port: number, host: string, platform: NodeJS.Platform = process.platform): Promise<number> {
  if (platform === 'win32' && port !== 0) {
    for (const address of probeAddresses(host)) if (await tcpAnswers(address, port)) throw addressInUse(port, host);
  }
  await listenTcp(server, port, host);
  return (server.address() as net.AddressInfo).port;
}

/** A port search skips at most this many system-reserved ports (Windows excluded ranges, `reservedPort`). */
const MAX_RESERVED_SKIPS = 1000;

/**
 * Listen with the preview server: `explicit` → exactly that port (0 = ephemeral); otherwise the first
 * free port after `mainPort` (up to +PORT_ATTEMPTS busy ones, reserved ones skipped; ephemeral when none
 * is free or the main port was 0).
 */
async function listenPreview(server: http.Server, mainPort: number, requestedMain: number, host: string, explicit: number | undefined): Promise<number> {
  if (explicit !== undefined) {
    try {
      return await claimTcp(server, explicit, host);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EADDRINUSE') throw new StartupError(`preview port ${explicit} is already in use on ${host}`, 'Start halugraph with another preview port: --preview-port <n> (or leave it out: the first free port after --port is used).');
      if (code === 'EACCES') {
        const problem = deniedPortProblem(explicit, 'preview port');
        throw new StartupError(problem.message, problem.hint);
      }
      throw err;
    }
  }
  if (requestedMain !== 0) {
    let busy = 0;
    let reserved = 0;
    for (let candidate = mainPort + 1; candidate <= 65535 && busy <= PORT_ATTEMPTS; candidate++) {
      try {
        return await claimTcp(server, candidate, host);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EADDRINUSE') busy++;
        else if (reservedPort(code) && ++reserved <= MAX_RESERVED_SKIPS) continue;
        else throw err;
      }
    }
  }
  return claimTcp(server, 0, host);
}

/**
 * Listen on `port`, or the next free one up to +20 busy ones unless `explicit` (or port 0); ports the
 * system reserved (Windows excluded ranges) are skipped without counting. `reserved` (an explicit preview
 * port) is never taken by the retry — only when it is `port` itself.
 */
async function listenWithRetry(server: http.Server, port: number, host: string, explicit: boolean, reserved?: number): Promise<number> {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new StartupError(`port ${port} is not a valid port`, 'Use --port with a number between 0 and 65535.');
  const searching = !explicit && port !== 0;
  let busy = 0;
  let skipped = 0;
  for (let candidate = port; candidate <= 65535; candidate++) {
    if (candidate !== port && candidate === reserved) continue;
    try {
      return await claimTcp(server, candidate, host);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (searching && code === 'EADDRINUSE' && busy < PORT_ATTEMPTS && candidate < 65535) {
        busy++;
        continue;
      }
      if (searching && reservedPort(code) && skipped < MAX_RESERVED_SKIPS && candidate < 65535) {
        skipped++;
        continue;
      }
      if (code === 'EADDRINUSE' || (searching && reservedPort(code))) {
        const what = skipped ? 'already in use or reserved by Windows' : 'already in use';
        const range = candidate !== port ? `ports ${port}–${candidate} are ${what}` : `port ${port} is ${what}`;
        throw new StartupError(`${range} on ${host}`, `Start halugraph with another port: --port <n> (or --port 0 for any free port).`);
      }
      if (code === 'EACCES') {
        const problem = deniedPortProblem(candidate, 'port');
        throw new StartupError(problem.message, problem.hint);
      }
      if (code === 'EADDRNOTAVAIL' || code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
        throw new StartupError(`cannot listen on host ${JSON.stringify(host)} (${code})`, 'Use --host 127.0.0.1 (the default) or an address of this machine.');
      }
      throw err;
    }
  }
  throw new StartupError(`port ${port} is not a valid port`, 'Use --port with a number between 0 and 65535.');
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

function listenPath(server: http.Server, socketPath: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

/**
 * Listen on the Windows named pipe; null (TCP only) on any problem. A pipe name that is taken belongs to
 * a live process (pipes vanish with their process — nothing stale to remove): another server for this
 * folder (normally caught by instance.json first) or a squatter; either way this server goes TCP-only.
 * Access: the default security descriptor of a named pipe — full control for the user who started
 * halugraph, SYSTEM and administrators; everyone else may at most open it for reading, which cannot send a
 * request (the counterpart of the unix socket's 0600; the same rules apply to a connection over SMB).
 */
async function listenPipe(server: http.Server, pipe: string, log: (line: string) => void): Promise<string | null> {
  try {
    await listenPath(server, pipe);
    return pipe;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EADDRINUSE') log(`halugraph: ${pipe} is in use by another process — the agent will connect over TCP`);
    else log(`halugraph: cannot listen on ${pipe} (${(err as Error).message}) — the agent will connect over TCP`);
    return null;
  }
}

/** Listen on the agent socket (unix socket, Windows named pipe); null (TCP only) on any problem. */
async function listenSocket(server: http.Server, socketPath: string, log: (line: string) => void): Promise<string | null> {
  if (isPipePath(socketPath)) return listenPipe(server, socketPath, log);
  if (process.platform === 'win32') return null; // a file path cannot be listened on there
  try {
    await fsp.mkdir(path.dirname(socketPath), { recursive: true });
    if (fs.existsSync(socketPath)) {
      if (await socketAnswers(socketPath)) {
        log(`halugraph: ${socketPath} is in use by another process — the agent will connect over TCP`);
        return null;
      }
      await fsp.rm(socketPath, { force: true });
    }
    await listenPath(server, socketPath);
    await fsp.chmod(socketPath, 0o600).catch(() => undefined);
    return socketPath;
  } catch (err) {
    log(`halugraph: cannot listen on ${socketPath} (${(err as Error).message}) — the agent will connect over TCP`);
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

/** *(M7)* Hosted options from the supervisor's spec file: an http(s) preview URL and a known Codex sandbox mode. */
function checkHosted(h: HostedStartOptions): void {
  let preview: URL | null = null;
  try {
    preview = new URL(h.previewBaseUrl);
  } catch {
    preview = null;
  }
  if (!preview || (preview.protocol !== 'https:' && preview.protocol !== 'http:')) {
    throw new StartupError(`hosted: previewBaseUrl ${JSON.stringify(h.previewBaseUrl)} is not an http(s) URL`, 'The cloud supervisor passes the project\'s preview URL, e.g. https://<preview-id>.<preview_domain>/preview/.');
  }
  if (h.codexSandbox !== 'none' && h.codexSandbox !== 'native') {
    throw new StartupError(`hosted: codexSandbox must be "none" or "native" (got ${JSON.stringify(h.codexSandbox)})`, 'Set docker.codex_sandbox in cloud.yaml to none or native.');
  }
  if (!h.info || typeof h.info.publicUrl !== 'string') throw new StartupError('hosted: info.publicUrl is missing', 'The cloud supervisor passes the HostedInfo of the project.');
  for (const [where, value] of [['push', h.push], ['info.push', h.info.push]] as const) {
    if (value !== undefined && !PUSH_MODES.includes(value)) {
      throw new StartupError(`hosted: ${where} must be "gateway" or "workspace" (got ${JSON.stringify(value)})`, 'The cloud supervisor passes workspace with auth: password, else gateway (spec §13.8).');
    }
  }
  if (h.push !== undefined && h.info.push !== undefined && h.push !== h.info.push) {
    throw new StartupError(`hosted: push "${h.push}" contradicts info.push "${h.info.push}"`, 'The cloud supervisor passes one push mode (spec §13.8).');
  }
  if (h.agents !== undefined && !(Array.isArray(h.agents) && h.agents.every(isOfferedAi))) {
    throw new StartupError(`hosted: agents must be a list of ${OFFERED_AIS.join(', ')}`, 'The cloud supervisor passes the AIs the site offers (spec §13.18).');
  }
  // *(halugraph AI, spec §13.17)* the model and two absolute file paths, or nothing
  if (h.ai !== undefined) {
    const ai: unknown = h.ai;
    const hint = 'The cloud supervisor passes the workspace\'s halugraph AI files (spec §13.17).';
    if (typeof ai !== 'object' || ai === null || Array.isArray(ai)) throw new StartupError('hosted: ai must be an object', hint);
    const a = ai as Record<string, unknown>;
    if (!isAiModel(a.model)) throw new StartupError(`hosted: ai.model ${JSON.stringify(a.model)} is not a Gemini model name`, hint);
    if (a.models !== undefined && !isAiModelList(a.models, a.model)) throw new StartupError(`hosted: ai.models ${JSON.stringify(a.models)} is not a list of 1 to 4 different Gemini model names, ai.model first`, hint);
    if (a.local !== undefined && !isAiLocalNamed(a.local)) throw new StartupError(`hosted: ai.local ${JSON.stringify(a.local)} is not a local model's id and name`, hint);
    for (const field of ['opencodeConfig', 'launcher'] as const) {
      const p = a[field];
      if (typeof p !== 'string' || !path.isAbsolute(p) || p.includes('\0')) throw new StartupError(`hosted: ai.${field} ${JSON.stringify(p)} is not an absolute path`, hint);
    }
  }
}

/** *(installers)* `appDir()`, or undefined when this halugraph has no templates folder (it could not start a project anyway). */
function ownAppDir(): string | undefined {
  try {
    return appDir();
  } catch {
    return undefined;
  }
}

/** Start the halugraph server for a project. See the module header for the steps. */
export async function startServer(opts: StartOptions): Promise<RunningServer> {
  const log = opts.log ?? (() => undefined);
  const root = canonicalRoot(opts.root);
  const host = opts.host ?? DEFAULT_HOST;
  const git = new Git(root, opts.git);
  if (!(await git.isAvailable())) {
    throw new StartupError('git is not installed (or not on PATH)', 'halugraph commits every save with git. Install git (https://git-scm.com/downloads) and start halugraph again.', 'git-missing');
  }
  const st = await fsp.stat(root).catch(() => null);
  if (st && !st.isDirectory()) throw new StartupError(`${root} is not a folder`, 'Give halugraph a folder path (it is created when missing).');
  if (opts.hosted) checkHosted(opts.hosted);

  return withStartLock(root, async () => {
    let initialized: InitResult | null = null;
    try {
      if (!(await isProject(root))) {
        // *(installers, spec §5.1)* never a new project inside an install folder or $HALUGRAPH_HOME (the uninstallers
        // delete an allow list there); asked before anything is written
        const refused = await initRefusal(root, opts.halugraphHome ?? process.env.HALUGRAPH_HOME ?? '');
        if (refused) throw new StartupError(refused, undefined, 'init-refused');
        initialized = await initProject(root, { name: opts.name, description: opts.description, git: opts.git });
      }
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
  // *(plugins, spec §5 Git)* Claude Code's personal files show no change, also in a project made before the rule
  // (git.ts: appended once to info/exclude); a failure is logged and never stops the start
  await git.ensurePersonalExcludes().catch((err: unknown) => log(`halugraph: could not add Claude Code's personal files to .git/info/exclude: ${err instanceof Error ? err.message : String(err)}`));
  const store = new ProjectStore(root);
  const compiles = new CompileManager(root, store, git, { seedCopy: opts.seedCopy });
  await compiles.load();
  const head = new HeadTracker(git);
  const uncommitted = new UncommittedTracker(git);
  const atto = new AttoIndex(root); // *(atto view, spec §15.1)*
  const refreshGit = (): void => void Promise.all([head.refresh(), uncommitted.refresh()]);
  await Promise.all([head.refresh(), uncommitted.refresh()]);
  let hlg: HlgFile = await store.readHlg();
  await store.assets.sweepStaleUploads(); // half-written uploads of a server that crashed
  await store.assets.list(); // the asset listing is part of the state from the first broadcast on
  // *(tracked prompts, spec §6.7)* nothing old enters the bridge: it only gives new entries to the store
  const conversation = new ConversationStore(root, git);
  await conversation.load();
  const bridge = new AgentBridge({ root, record: (e) => conversation.add(e), undone: () => store.graphChanges.takeUndone('message') });
  const pollingFs = opts.poll === undefined ? pollingFilesystem(root) : null;
  const polling: string | null = opts.poll === true ? 'forced by --poll / HALUGRAPH_POLL' : pollingFs ? `the project is on a ${pollingFs} file system` : null;

  let port: number | null = null;
  let previewPort: number | null = null;
  let url = '';
  let previewBaseUrl = '';
  let socket: string | null = null;
  // the upload limit (spec §12; the UI refuses bigger files before uploading): at least 1 byte
  const maxAttachmentBytes = opts.maxAttachmentMb === undefined ? DEFAULT_MAX_ATTACHMENT_BYTES : Math.max(1, Math.floor(opts.maxAttachmentMb * 1024 * 1024));
  const prepared = await prepareTerminals(host, opts.terminal);
  const terminals = new TerminalManager({ root, url: () => url, backend: prepared.backend, availability: prepared.availability, maxSessions: opts.maxTerminals, reaper: true });
  const terminalAccess: TerminalAccess = { manager: terminals, token: createTerminalToken() };
  const hosted = opts.hosted;
  // *(M7, auth: password)* the published hosted info carries the push mode (`workspace`: git routes as locally)
  const hostedInfo = hosted ? publishedHostedInfo(hosted) : undefined;
  // *(installers, spec §5.2, §14.7)* the folder this server's code runs from (instance.json's `app`), and
  // ProjectInfo.install when that is an installed copy's version folder (local mode only; read again by the routes)
  const appFolder = opts.app === undefined ? ownAppDir() : (opts.app ?? undefined);
  const install = !hosted && appFolder ? installInfoSource(appFolder) : undefined;
  await install?.refresh();
  const info = (): ProjectInfo => ({
    root,
    hlg,
    version: HALUGRAPH_VERSION,
    url,
    // *(M7)* hosted: the project's public preview origin (the UI resolves compile events against it; agent texts test at
    // hosted.localPreviewBaseUrl and quote this one only as the artist's address — spec §13.7 Preview access)
    previewBaseUrl: hosted ? hosted.previewBaseUrl : previewBaseUrl,
    socket,
    maxAttachmentBytes,
    pid: process.pid,
    platform: process.platform,
    terminal: terminals.availability,
    // *(M7, spec §13.7 Preview access)* the preview listener inside the workspace, where the agent tests builds: set by
    // this server only (a value in the supervisor's info is replaced), once listening; its port changes with a restart
    ...(hostedInfo ? { hosted: { ...hostedInfo, ...(previewBaseUrl ? { localPreviewBaseUrl: previewBaseUrl } : {}) } } : {}),
    ...(install?.get() ? { install: install.get() } : {}),
  });
  const security: SecurityOptions = { host, port: () => port, allowOrigins: opts.allowOrigins ?? [] };

  let requestShutdown: () => void = () => undefined;
  const uiDir = opts.uiDir === null ? null : findUiDir(opts.uiDir ?? undefined);
  // one implementation of the agent operations for the HTTP routes and the MCP tools
  const ops = createAgentOps({ root, store, compiles, bridge, info, agentCompileGate: hosted?.agentCompileGate, conversation });
  // *(M7)* push / pull (spec §13.8) and the activity the cloud supervisor reads (§13.4)
  const pulledAgentFiles = hosted?.pulledAgentFiles;
  const gitRemote = new GitRemoteService({
    root,
    store,
    git: opts.git,
    hosted: hostedInfo,
    onChange: refreshGit,
    ...(pulledAgentFiles ? { pulled: (paths) => pulledAgentFiles(root, paths) } : {}),
    log: (text, level) => bridge.log({ source: 'server', level, text }),
  });
  // *(installers)* a desktop server's idle stop reads this activity with its own (injected) clock
  const agentActivity = new AgentActivity(opts.idleStop?.now);
  let hubRef: WsHub | null = null;
  // *(M7)* hosted: Codex without its own sandbox unless `native`, and the sign-in hints (Codex's device auth,
  // *(OpenCode)* OpenCode's sign-in while no model is set up — spec §13.4); both modes: the project root (§11.6)
  // *(M7, zip)* hosted: the agent-files record of an imported project (spec §11.6), bound to this root
  const readAgentFiles = hosted?.agentFiles;
  const dismissAgentFiles = hosted?.dismissAgentFiles;
  // *(halugraph AI, spec §13.17)* hosted: OpenCode with the workspace's halugraph AI while its files exist (local: never)
  const launcher = hosted
    ? agentLauncher({
        codexArgs: hosted.codexSandbox === 'none' ? CODEX_HOSTED_SANDBOX_ARGS : [],
        loginHints: true,
        projectRoot: root,
        hosted: true,
        ...(hosted.ai ? { halugraphAi: hosted.ai } : {}),
        ...(hosted.agents ? { offer: hosted.agents } : {}),
        autoStart: {
          agentSeen: () => bridge.presence().connected || bridge.presence().lastSeen !== undefined,
          allowed: () => git.autoStartAllowed(),
          setAllowed: (allowed) => git.setAutoStartAllowed(allowed),
          started: () => void (bridge.pendingEvents > 0 && terminals.autoUsed()),
          notWritten: (err) => {
            const why = err instanceof Error ? err.message : String(err);
            bridge.log({ source: 'server', level: 'warning', text: say`Your choice of AI could not be written to this project's git configuration (${why}). It holds until halugraph is started again; halugraph goes on trying to write it.` });
          },
        },
        ...(readAgentFiles ? { agentFiles: () => readAgentFiles(root) } : {}),
        ...(dismissAgentFiles ? { dismissAgentFiles: () => dismissAgentFiles(root) } : {}),
      })
    : agentLauncher({ projectRoot: root });
  const app = createApp({
    ops,
    root,
    store,
    git,
    compiles,
    bridge,
    info,
    uiDir,
    onShutdown: () => requestShutdown(),
    head,
    uncommitted,
    atto,
    security,
    maxAttachmentBytes,
    terminals: { access: terminalAccess, plugins: opts.terminalPlugins ?? [launcher] },
    gitRemote,
    conversation,
    activity: { agent: agentActivity, uiClients: () => hubRef?.clientCount ?? 0 },
    ...(install ? { install } : {}),
  });

  const tcp = http.createServer(app);
  const unix = http.createServer(app);
  const preview = http.createServer(
    createPreviewApp({
      root,
      compiles,
      // *(M7)* hosted: the browser's page is on the public preview origin, and its module scripts and crossorigin
      // stylesheets carry that Origin — the preview listener's own origin there (never the API's: `security`)
      security: { host, port: () => previewPort, allowOrigins: hosted ? [new URL(hosted.previewBaseUrl).origin] : [] },
      projectName: () => hlg.name,
      // *(M7)* hosted: the project's public page (the 404 page and the index link there)
      uiUrl: () => (hosted ? hosted.info.publicUrl : url),
    }),
  );
  for (const s of [tcp, unix, preview]) s.on('clientError', (_err, sock) => sock.destroy());
  const hub: WsHub = attachWebSocket(tcp, { getState: () => ({ ...buildServerState({ info: info(), bridge, compiles, head: head.get(), assets: store.assets.current(), conversation: conversation.state(), graphChanges: store.graphChanges.list(), uncommitted: uncommitted.get() }), terminals: terminals.list() }), security });
  hubRef = hub;
  // terminal sessions: only on the main TCP server — never the agent socket, never the preview origin
  const terminalWs: TerminalWs = attachTerminalWebSocket(tcp, { access: terminalAccess, security });
  // the MCP endpoint (spec §6.5): the agent socket / named pipe and TCP — never the preview origin
  const mcp: McpHub = createMcpHub({ services: { root, info, bridge, store, compiles, ops, agentActivity, autoUnused: () => terminals.autoUnused(), onAutoUsed: (fn) => (terminals.on('used', fn), () => void terminals.off('used', fn)) }, security, ...opts.mcp });
  mcp.attach(tcp, 'tcp');
  mcp.attach(unix, 'socket');
  let watcher: ProjectWatcher | null = null;

  /** Stop everything started so far (used by close() and by a failed start). */
  const teardown = async (): Promise<void> => {
    const force = setTimeout(() => {
      tcp.closeAllConnections();
      unix.closeAllConnections();
      preview.closeAllConnections();
    }, FORCE_CLOSE_MS);
    force.unref();
    bridge.shutdown(); // blocked waits answer with shutdown events before the servers close
    // seed copies stop between files (a partial app/ is cleaned up by the next start, §5.6)
    // terminals: every process tree ends (≤ ~2.2 s, in parallel with the rest)
    // MCP sessions: in-flight answers (the shutdown events above) go out, then the pipes close (≤ 2 s)
    await Promise.all([
      watcher?.close().catch(() => undefined),
      hub.close(),
      terminalWs.close(),
      terminals.close().catch(() => undefined),
      compiles.close().catch(() => undefined),
      mcp.close().catch(() => undefined),
      gitRemote.close().catch(() => undefined), // *(M7)* a running push / pull: its git process tree ends
      conversation.close().catch(() => undefined), // *(tracked prompts)* queued entries reach the disk (≤ 2 s)
    ]);
    await Promise.all([closeHttpServer(tcp), closeHttpServer(unix), closeHttpServer(preview)]);
    clearTimeout(force);
    bridge.dispose();
  };

  try {
    port = await listenWithRetry(tcp, opts.port ?? DEFAULT_PORT, host, opts.explicitPort ?? false, opts.previewPort || undefined);
    url = `http://${urlHost(host)}:${port}/`;
    previewPort = await listenPreview(preview, port, opts.port ?? DEFAULT_PORT, host, opts.previewPort);
    previewBaseUrl = `http://${urlHost(host)}:${previewPort}/preview/`;
    if (opts.socket !== false) socket = await listenSocket(unix, chooseSocketPath(root), log);

    const refreshHlg = (): void => {
      store
        .readHlg()
        .then((next) => {
          hlg = next;
          hub.scheduleState();
          mcp.projectChanged();
        })
        .catch(() => undefined);
    };
    const onFiles = (changes: FileChange[]): void => {
      hub.broadcast({ type: 'files', changes });
      mcp.filesChanged(changes);
      if (changes.some((c) => c.kind === 'project')) refreshHlg();
      void uncommitted.refresh();
    };
    bridge.on('change', () => hub.scheduleState());
    // *(auto start, spec §13.4)* a message, an answer or a compile for the agent: a session that started by itself is used now
    bridge.on('enqueued', () => terminals.autoUsed());
    bridge.on('notification', (notification: NotificationEntry) => hub.broadcast({ type: 'notification', notification }));
    bridge.on('log', (entry: LogEntry) => mcp.log(entry));
    compiles.on('change', (compile: CompileRecord) => {
      hub.broadcast({ type: 'compile', compile });
      hub.scheduleState();
      mcp.compileChanged(compile);
    });
    compiles.on('removed', (id: string) => {
      hub.scheduleState(); // a deleted compile disappears with the next state
      mcp.compileRemoved(id);
    });
    head.on('change', () => hub.scheduleState());
    uncommitted.on('change', () => hub.scheduleState());
    conversation.on('change', () => hub.scheduleState()); // the choice, the number of files, a problem
    store.assets.on('change', (listing: AssetInfo[]) => {
      hub.scheduleState(); // uploads, cleanups, external changes (watcher)
      mcp.assetsChanged(listing);
    });
    atto.on('change', (listing: AttoListResponse) => hub.broadcast({ type: 'atto', ...listing }));
    terminals.on('exited', (id: string) => bridge.terminalEnded(id)); // *(tracked prompts, spec §6.7)* the agent in it is gone
    terminals.on('change', () => hub.scheduleState()); // sessions opened / exited / closed, titles, sizes
    store.on('files', onFiles);
    store.on('saved', (res: SaveResponse) => {
      hub.broadcast({ type: 'saved', commit: res.commit, message: res.message });
      refreshHlg();
      refreshGit();
    });

    watcher = watchProject(
      root,
      store,
      (changes) => {
        onFiles(changes);
        void head.refresh(); // an external commit / checkout usually changes files too
      },
      {
        usePolling: polling !== null,
        onError: (err) => log(`halugraph: file watcher error: ${err.message}`),
        onAssets: () => void store.assets.refresh().catch(() => undefined),
        onAtto: (files) => void Promise.all([atto.refresh(files), uncommitted.refresh()]),
      },
    );
    await withTimeout(watcher.ready, WATCHER_READY_TIMEOUT_MS);
    await atto.refresh();

    const instance: InstanceInfo = { pid: process.pid, root, url, host, port, previewPort, socket, version: HALUGRAPH_VERSION, startedAt: new Date().toISOString(), ...(appFolder ? { app: appFolder } : {}) };
    await writeInstance(instance);
    await register(instance);
  } catch (err) {
    await teardown();
    await removeInstance(root).catch(() => undefined);
    throw err;
  }
  bridge.log({ source: 'server', text: `${siteNames()?.name ?? `halugraph ${HALUGRAPH_VERSION}`} started at ${url} (previews on ${previewBaseUrl})` });

  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => (resolveClosed = r));
  let closing: Promise<void> | null = null;
  let idleStop: IdleStop | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      idleStop?.stop();
      await teardown();
      // only remove what is ours (same pid AND url — tests run several servers in one process)
      const current = await readInstance(root);
      if (!current || (current.pid === process.pid && current.url === url)) await removeInstance(root);
      else if (socket && !isPipePath(socket)) await fsp.rm(socket, { force: true }).catch(() => undefined);
      await unregister(root, process.pid);
      resolveClosed();
    })();
    return closing;
  };
  requestShutdown = () => void close();

  if (opts.idleStop) {
    // *(installers, spec §14.5)* the values of GET /api/activity and the running terminals, read every minute
    const now = opts.idleStop.now ?? Date.now;
    idleStop = startIdleStop({
      read: () =>
        activityReading({
          terminals,
          lastAgentActivityAt: () => agentActivity.lastAt(),
          compiles: () => compiles.list(),
          uiClients: () => hub.clientCount,
        }),
      startedAt: now(),
      now,
      onIdle: () => {
        log(DESKTOP_TEXT.idleStop);
        void close();
      },
      ...(opts.idleStop.timer ? { timer: opts.idleStop.timer } : {}),
      ...(opts.idleStop.checkMs !== undefined ? { checkMs: opts.idleStop.checkMs } : {}),
    });
  }

  if (opts.open) openBrowser(url);

  return {
    root,
    url,
    previewBaseUrl,
    socket,
    polling,
    info,
    initialized,
    uiDir,
    terminals,
    remoteTerminals: prepared.remote,
    bridge,
    store,
    compiles,
    mcp,
    port: port!,
    previewPort: previewPort!,
    terminalToken: terminalAccess.token,
    gitRemote,
    ...(idleStop ? { idleStop } : {}),
    closed,
    close,
  };
}
