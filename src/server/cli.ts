/**
 * The `halugraph` command line (spec §5.1).
 *
 *   halugraph [path] [options]              init (if needed) + start the server for the project at path
 *   halugraph init [path] [--name N] [--description D]
 *   halugraph list [--json]
 *   halugraph stop [path]
 *   halugraph --version | --help        (also bare `help` / `version`; a folder of that name: ./help)
 *
 * Exit codes: 0 normal shutdown · 1 usage / startup error · 3 already running for this project.
 * The start command prints four lines (the e2e tests parse "listening on <url>"), then
 * "halugraph: previews on <previewBaseUrl>" and optional lines (polling, initialized, UI not built; on
 * stderr the terminal warning / unavailability, `terminalLines`),
 * then runs until
 * SIGINT / SIGTERM / SIGHUP (Windows: SIGINT = Ctrl+C, SIGBREAK = Ctrl+Break, SIGHUP = console window
 * closed; platform.ts `stopSignals`) or `POST /api/shutdown`. A signal
 * more than 1 s after the first forces exit 1; closer ones are the same Ctrl+C delivered twice
 * (process group + a forwarding parent) and are ignored — see createSignalHandler.
 *
 * `main(argv, io)` returns the exit code (in-process tests); `run()` is the process entry used by
 * bin/halugraph.js and when this file is executed directly (tsx or the bundled dist/server/cli.mjs).
 */
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { HALUGRAPH_VERSION } from '../shared/version';
import { DEFAULT_MAX_ATTACHMENT_MB } from './assets';
import { initProject, isProject } from './init';
import { detectRunningInstance, instanceFile, listInstances } from './instance';
import { openBrowser } from './open';
import { canonicalRoot, isStoreError } from './paths';
import { agentStartLine, stopSignals, userShellQuote } from './platform';
import { AlreadyRunningError, DEFAULT_HOST, DEFAULT_PORT, StartupError, startServer } from './server';
import { TERMINAL_OFF_REASON } from './terminal/config';
import type { ProjectInfo } from '../shared/types';

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_ALREADY_RUNNING = 3;
/** `halugraph stop` waits this long for the server process to go away. */
const STOP_TIMEOUT_MS = 5000;
/** Repeated stop signals within this window count as one (see createSignalHandler). */
export const DUPLICATE_SIGNAL_MS = 1000;

export type Command = 'start' | 'init' | 'list' | 'stop' | 'help' | 'version';

export interface CliOptions {
  command: Command;
  /** Project folder (start / init / stop). */
  path: string;
  port: number;
  /** --port or HALUGRAPH_PORT given → no auto-increment. */
  explicitPort: boolean;
  /** --preview-port / HALUGRAPH_PREVIEW_PORT (undefined → the first free port after the main port). */
  previewPort?: number;
  /** --poll / --no-poll / HALUGRAPH_POLL (undefined → auto: poll on network / VM file systems). */
  poll?: boolean;
  host: string;
  open: boolean;
  uiDir?: string;
  name?: string;
  description?: string;
  allowOrigins: string[];
  json: boolean;
  /** --max-attachment-mb / HALUGRAPH_MAX_ATTACHMENT_MB (undefined → 50 MB). */
  maxAttachmentMb?: number;
  /** *(M5)* false: --no-terminal / HALUGRAPH_NO_TERMINAL=1 (spec §11). */
  terminal: boolean;
  /** *(M5)* --allow-remote-terminal: terminals also with a non-loopback --host. */
  allowRemoteTerminal: boolean;
}

/** Output sinks (tests capture them). */
export interface CliIO {
  out: (line: string) => void;
  err: (line: string) => void;
  /** Whether stdout is a terminal (default for --open). */
  isTTY: boolean;
}

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export const HELP = `halugraph ${HALUGRAPH_VERSION} — patch nodes into graphs; an AI agent compiles them into a web app.

Usage:
  halugraph [path] [options]        initialize (if needed) and start the server for the project at path
                                    (default: the current folder)
  halugraph init [path] [--name N] [--description D]
                                    initialize a project only (no server)
  halugraph list [--json]           list running halugraph servers
  halugraph stop [path]             stop the server of the project at path
  halugraph --version | --help      (also: halugraph help / halugraph version)

Options:
  --port <n>            port (default ${DEFAULT_PORT}; tries up to +20 when busy unless given explicitly; 0 = any free port)
  --preview-port <n>    port of the preview origin (default: the first free port after --port; with --port 0 any
                        free port). Previews get their own origin so generated apps cannot call the halugraph API.
  --host <h>            host to listen on (default ${DEFAULT_HOST})
  --poll / --no-poll    watch project files by polling (default: only on network / VM file systems such as
                        WSL /mnt/c, NFS, SMB, Windows UNC shares and \\\\wsl$ paths — where native file events
                        do not arrive)
  --open / --no-open    open the browser (default: only when stdout is a terminal)
  --name <n>            project name (used when initializing; default: the folder name)
  --description <d>     what you are building (used when initializing)
  --ui-dir <dir>        serve a different UI build (tests)
  --allow-origin <o>    also accept requests from this origin (e.g. http://localhost:5173 for the dev server)
  --max-attachment-mb <n>  largest file that can be attached to a node, in MB (default ${DEFAULT_MAX_ATTACHMENT_MB})
  --no-terminal         no terminals in the web UI (they run commands as you; on by default when --host is
                        this machine only)
  --allow-remote-terminal  allow terminals although --host is reachable from other machines (dangerous)

Environment:
  HALUGRAPH_HOME        registry of running servers (default ~/.halugraph)
  HALUGRAPH_PORT        default port (counts as explicit)
  HALUGRAPH_PREVIEW_PORT  preview port (like --preview-port)
  HALUGRAPH_POLL        1 / 0: force polling on / off (like --poll / --no-poll)
  HALUGRAPH_UI_DIR      UI build folder (like --ui-dir)
  HALUGRAPH_MAX_ATTACHMENT_MB  attachment size limit (like --max-attachment-mb)
  HALUGRAPH_NO_TERMINAL 1: no terminals (like --no-terminal)

Exit codes: 0 stopped normally · 1 usage or startup error · 3 already running for this project.`;

function parsePort(value: string, source: string): number {
  if (!/^\d+$/.test(value.trim())) throw new UsageError(`${source} must be a port number between 0 and 65535 (got ${JSON.stringify(value)})`);
  const port = Number(value);
  if (port > 65535) throw new UsageError(`${source} must be a port number between 0 and 65535 (got ${JSON.stringify(value)})`);
  return port;
}

/** Largest --max-attachment-mb accepted (100 GB — beyond any sensible attachment). */
const MAX_ATTACHMENT_MB_LIMIT = 100_000;

function parseMegabytes(value: string, source: string): number {
  const v = value.trim();
  const mb = Number(v);
  if (!/^\d+(\.\d+)?$/.test(v) || !(mb > 0) || mb > MAX_ATTACHMENT_MB_LIMIT) {
    throw new UsageError(`${source} must be a number of megabytes above 0 and at most ${MAX_ATTACHMENT_MB_LIMIT} (got ${JSON.stringify(value)})`);
  }
  return mb;
}

/** An on / off environment switch: 1 / true / yes / on or 0 / false / no / off (any case). */
function parseSwitch(value: string, source: string): boolean {
  const v = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  throw new UsageError(`${source} must be 1 or 0 (got ${JSON.stringify(value)})`);
}

/** node:util parseArgs with the halugraph options; parse failures become UsageErrors. */
function parseRaw(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      options: {
        port: { type: 'string' },
        'preview-port': { type: 'string' },
        poll: { type: 'boolean' },
        'no-poll': { type: 'boolean' },
        host: { type: 'string' },
        open: { type: 'boolean' },
        'no-open': { type: 'boolean' },
        name: { type: 'string' },
        description: { type: 'string' },
        'ui-dir': { type: 'string' },
        'allow-origin': { type: 'string', multiple: true },
        'max-attachment-mb': { type: 'string' },
        'no-terminal': { type: 'boolean' },
        'allow-remote-terminal': { type: 'boolean' },
        json: { type: 'boolean' },
        version: { type: 'boolean', short: 'v' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
}

/** Parse the command line (throws UsageError). `isTTY` decides the --open default. */
export function parseCli(argv: string[], env: NodeJS.ProcessEnv = process.env, isTTY = false): CliOptions {
  const { values, positionals } = parseRaw(argv);
  let command: Command = 'start';
  let rest = positionals;
  if (positionals[0] === 'init' || positionals[0] === 'list' || positionals[0] === 'stop') {
    command = positionals[0];
    rest = positionals.slice(1);
  } else if (positionals.length === 1 && (positionals[0] === 'help' || positionals[0] === 'version')) {
    // `halugraph help` would otherwise create and start a project folder named "help" (use ./help for that)
    command = positionals[0];
    rest = [];
  }
  if (command === 'list' && rest.length) throw new UsageError('list takes no path');
  if (rest.length > 1) throw new UsageError(`too many arguments: ${rest.map((a) => JSON.stringify(a)).join(' ')} (quote paths that contain spaces)`);
  if (values.help) command = 'help';
  else if (values.version) command = 'version';

  let port = DEFAULT_PORT;
  let explicitPort = false;
  if (values.port !== undefined) {
    port = parsePort(values.port, '--port');
    explicitPort = true;
  } else if (env.HALUGRAPH_PORT) {
    port = parsePort(env.HALUGRAPH_PORT, 'HALUGRAPH_PORT');
    explicitPort = true;
  }
  let previewPort: number | undefined;
  if (values['preview-port'] !== undefined) previewPort = parsePort(values['preview-port'], '--preview-port');
  else if (env.HALUGRAPH_PREVIEW_PORT) previewPort = parsePort(env.HALUGRAPH_PREVIEW_PORT, 'HALUGRAPH_PREVIEW_PORT');
  if (previewPort !== undefined && previewPort !== 0 && previewPort === port) {
    throw new UsageError(`the preview port must differ from the main port (both are ${port}) — previews need their own origin`);
  }
  let maxAttachmentMb: number | undefined;
  if (values['max-attachment-mb'] !== undefined) maxAttachmentMb = parseMegabytes(values['max-attachment-mb'], '--max-attachment-mb');
  else if (env.HALUGRAPH_MAX_ATTACHMENT_MB) maxAttachmentMb = parseMegabytes(env.HALUGRAPH_MAX_ATTACHMENT_MB, 'HALUGRAPH_MAX_ATTACHMENT_MB');
  let poll: boolean | undefined;
  if (values['no-poll']) poll = false;
  else if (values.poll) poll = true;
  else if (env.HALUGRAPH_POLL) poll = parseSwitch(env.HALUGRAPH_POLL, 'HALUGRAPH_POLL');

  const options: CliOptions = {
    command,
    path: rest[0] ?? '.',
    port,
    explicitPort,
    host: values.host?.trim() || DEFAULT_HOST,
    open: values['no-open'] ? false : values.open ? true : isTTY,
    allowOrigins: values['allow-origin'] ?? [],
    json: values.json ?? false,
    terminal: !(values['no-terminal'] || (env.HALUGRAPH_NO_TERMINAL ? parseSwitch(env.HALUGRAPH_NO_TERMINAL, 'HALUGRAPH_NO_TERMINAL') : false)),
    allowRemoteTerminal: values['allow-remote-terminal'] ?? false,
  };
  if (previewPort !== undefined) options.previewPort = previewPort;
  if (poll !== undefined) options.poll = poll;
  if (maxAttachmentMb !== undefined) options.maxAttachmentMb = maxAttachmentMb;
  if (values['ui-dir'] !== undefined) options.uiDir = values['ui-dir'];
  if (values.name !== undefined) options.name = values.name;
  if (values.description !== undefined) options.description = values.description;
  return options;
}

function reportError(err: unknown, io: CliIO): number {
  if (err instanceof StartupError || isStoreError(err)) {
    io.err(`halugraph: error: ${err.message}`);
    if (err.hint) io.err(`halugraph: hint: ${err.hint}`);
  } else {
    io.err(`halugraph: error: ${(err as Error)?.stack ?? String(err)}`);
  }
  return EXIT_ERROR;
}

async function runInit(opts: CliOptions, io: CliIO): Promise<number> {
  const root = canonicalRoot(opts.path);
  try {
    const wasProject = await isProject(root);
    const res = await initProject(root, { name: opts.name, description: opts.description });
    if (wasProject) {
      io.out(`halugraph: ${root} is already a halugraph project${res.created.length ? ` (restored ${res.created.length} missing template files)` : ''}`);
    } else {
      io.out(`halugraph: initialized a new project at ${root} (${res.created.length} files${res.skipped.length ? `, ${res.skipped.length} existing files kept` : ''})`);
    }
    if (res.gitInitialized) io.out('halugraph: created a git repository for it');
    if (res.commit) io.out(`halugraph: committed ${res.commit.slice(0, 7)} "halugraph: initialize project"`);
    io.out(`Start it with:  halugraph ${userShellQuote(root)}`);
    return EXIT_OK;
  } catch (err) {
    return reportError(err, io);
  }
}

async function runList(opts: CliOptions, io: CliIO): Promise<number> {
  const instances = await listInstances();
  if (opts.json) {
    io.out(JSON.stringify(instances, null, 2));
    return EXIT_OK;
  }
  if (!instances.length) {
    io.out('halugraph: no running instances');
    return EXIT_OK;
  }
  for (const i of instances) io.out(`${i.url}  pid ${i.pid}  ${i.root}`);
  return EXIT_OK;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function runStop(opts: CliOptions, io: CliIO): Promise<number> {
  const root = canonicalRoot(opts.path);
  const { running } = await detectRunningInstance(root);
  if (!running) {
    io.err(`halugraph: not running for ${root}`);
    return EXIT_ERROR;
  }
  try {
    const res = await fetch(new URL('api/shutdown', running.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(STOP_TIMEOUT_MS),
    });
    await res.body?.cancel();
  } catch (err) {
    io.err(`halugraph: could not reach the server at ${running.url}: ${(err as Error).message}`);
    return EXIT_ERROR;
  }
  const until = Date.now() + STOP_TIMEOUT_MS;
  while (pidAlive(running.pid) && fs.existsSync(instanceFile(root))) {
    if (Date.now() > until) {
      io.err(`halugraph: ${root} did not stop within ${STOP_TIMEOUT_MS / 1000} s (pid ${running.pid})`);
      return EXIT_ERROR;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  io.out(`halugraph: stopped ${root} (pid ${running.pid})`);
  return EXIT_OK;
}

export interface SignalHandlerOptions {
  /** First signal: stop gracefully. */
  stop: (signal: NodeJS.Signals) => void;
  /** A signal after the duplicate window: the user insists — exit now. */
  force: (signal: NodeJS.Signals) => void;
  /** Clock (tests). */
  now?: () => number;
  /** Signals this soon after the first are the same stop request (default DUPLICATE_SIGNAL_MS). */
  duplicateWindowMs?: number;
}

/**
 * The start command's SIGINT / SIGTERM / SIGHUP policy: the first signal stops gracefully; a signal within
 * `duplicateWindowMs` of it is ignored (one Ctrl+C often arrives twice — the terminal signals the whole
 * process group while a parent such as npm or scripts/dev.mjs forwards it); a later one forces exit 1.
 */
export function createSignalHandler(opts: SignalHandlerOptions): (signal: NodeJS.Signals) => void {
  const now = opts.now ?? Date.now;
  const windowMs = opts.duplicateWindowMs ?? DUPLICATE_SIGNAL_MS;
  let firstAt: number | null = null;
  return (signal) => {
    if (firstAt === null) {
      firstAt = now();
      opts.stop(signal);
    } else if (now() - firstAt > windowMs) {
      opts.force(signal);
    }
  };
}

async function runStart(opts: CliOptions, io: CliIO): Promise<number> {
  let server;
  try {
    server = await startServer({
      root: opts.path,
      port: opts.port,
      host: opts.host,
      explicitPort: opts.explicitPort,
      previewPort: opts.previewPort,
      poll: opts.poll,
      uiDir: opts.uiDir,
      name: opts.name,
      description: opts.description,
      allowOrigins: opts.allowOrigins,
      maxAttachmentMb: opts.maxAttachmentMb,
      terminal: { enabled: opts.terminal, allowRemote: opts.allowRemoteTerminal },
      log: io.err,
    });
  } catch (err) {
    if (err instanceof AlreadyRunningError) {
      io.err(err.message);
      if (opts.open) openBrowser(err.url);
      return EXIT_ALREADY_RUNNING;
    }
    return reportError(err, io);
  }
  // before anything is printed: whoever waits for "listening on" may signal right away, and a signal
  // without a handler kills the process without cleanup (instance.json, registry entry)
  const onSignal = createSignalHandler({
    stop: (signal) => {
      // SIGHUP: the terminal / console window is gone — a failing write must not crash the cleanup
      process.stdout.on('error', () => undefined);
      process.stderr.on('error', () => undefined);
      io.out(`halugraph: stopping (${signal})…`);
      void server.close();
    },
    force: (signal) => {
      io.err(`halugraph: ${signal} again — exiting immediately`);
      process.exit(EXIT_ERROR);
    },
  });
  const signals = stopSignals();
  for (const s of signals) process.on(s, onSignal);
  const info = server.info();
  io.out(`halugraph ${HALUGRAPH_VERSION} — project "${info.hlg.name}" at ${server.root}`);
  io.out(`halugraph: listening on ${server.url}`);
  io.out(server.socket ? `halugraph: agent socket ${server.socket}` : 'halugraph: agent socket unavailable — the agent client connects over TCP');
  io.out(agentStartLine(server.root));
  io.out(`halugraph: previews on ${server.previewBaseUrl}`);
  if (server.polling) io.out(`halugraph: watching files by polling (${server.polling})`);
  if (server.initialized) io.out(`halugraph: initialized a new project (${server.initialized.created.length} files${server.initialized.commit ? `, committed ${server.initialized.commit.slice(0, 7)}` : ''})`);
  if (!server.uiDir) io.out('halugraph: UI not built — run "npm run build" in the halugraph checkout (the browser shows a placeholder page)');
  for (const line of terminalLines(info.terminal, server.remoteTerminals, opts.host)) io.err(line);
  if (opts.open) openBrowser(server.url);

  await server.closed;
  for (const s of signals) process.off(s, onSignal);
  io.out('halugraph: stopped');
  return EXIT_OK;
}

/**
 * What the start command says about terminals (spec §11), after the documented lines, on stderr: a warning
 * when they are allowed on a non-loopback host; why they are unavailable, unless the user turned them off.
 */
export function terminalLines(terminal: ProjectInfo['terminal'], remote: boolean, host: string): string[] {
  if (!terminal) return [];
  if (terminal.available) {
    return remote ? [`halugraph: WARNING: terminals are allowed on ${host} (--allow-remote-terminal) — anyone who can open the UI from another machine can run commands as you`] : [];
  }
  if (terminal.reason === TERMINAL_OFF_REASON) return [];
  return [`halugraph: terminals unavailable — ${terminal.reason ?? 'unknown reason'} (the Agent panel shows the manual instructions)`];
}

const defaultIO: CliIO = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  isTTY: Boolean(process.stdout.isTTY),
};

/** Run one command; resolves with the exit code (for `start`: once the server stopped). */
export async function main(argv: string[], io: CliIO = defaultIO): Promise<number> {
  let opts: CliOptions;
  try {
    opts = parseCli(argv, process.env, io.isTTY);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    io.err(`halugraph: ${err.message}`);
    io.err('Run "halugraph --help" for usage.');
    return EXIT_ERROR;
  }
  switch (opts.command) {
    case 'version':
      io.out(`halugraph ${HALUGRAPH_VERSION}`);
      return EXIT_OK;
    case 'help':
      io.out(HELP);
      return EXIT_OK;
    case 'init':
      return runInit(opts, io);
    case 'list':
      return runList(opts, io);
    case 'stop':
      return runStop(opts, io);
    case 'start':
      return runStart(opts, io);
  }
}

/** Process entry: run main() and exit with its code (after stdout drained; forced after 2 s). */
export async function run(argv: string[] = process.argv.slice(2)): Promise<void> {
  const code = await main(argv).catch((err: unknown) => reportError(err, defaultIO));
  process.exitCode = code;
  setTimeout(() => process.exit(code), 2000).unref();
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) void run();
