/**
 * The `halugraph` command line (spec §5.1).
 *
 *   halugraph [path] [options]              init (if needed) + start the server for the project at path
 *   halugraph init [path] [--name N] [--description D]
 *   halugraph list [--json]
 *   halugraph stop [path | --all [--app-under <dir>]]
 *   halugraph check [--json] · update [--on | --off] · uninstall [--yes]      (installers, spec §14)
 *   halugraph --version | --help        (also bare `help` / `version`; a folder of that name: ./help)
 *
 * *(installers)* Without a path (`NO_PATH_INSIDE_PROJECT`, `STOP_NO_PATH` of `src/shared/desktop.ts`): `halugraph`
 * starts the project the current folder is in (`projectContaining`; never home or a root), else runs the folder
 * picker of the desktop flow (`desktop/flow.ts`; without one: `noProjectHere`, exit 1); `halugraph stop` stops the
 * project the current folder is in (home and roots included). `--desktop` (the launchers) always runs the flow: the
 * picker, the login shell's PATH, error dialogs, the background update check and the idle stop; `--detach` (POSIX
 * launchers) re-spawns the process detached first (`desktop/detach.ts`) and exits 0. `check`, `update`, `uninstall`
 * and `stop --all` are `desktop/commands.ts`; the updater, the dependency report and the start page come through
 * `DesktopHooks` (`desktop/hooks.ts`, injected by the tests through `main(argv, io, deps)`).
 *
 * Exit codes: 0 normal shutdown · 1 usage / startup error (also a cancelled folder picker, `check` with a required
 * dependency missing, a failed `update`) · 3 already running for this project.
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
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DESKTOP_TEXT, NO_PATH_INSIDE_PROJECT, STOP_NO_PATH, installPaths } from '../shared/desktop';
import { HALUGRAPH_VERSION } from '../shared/version';
import { DEFAULT_MAX_ATTACHMENT_MB } from './assets';
import { projectContaining } from './desktop/classify';
import { runCheck, runStopAll, runUninstall, runUpdateCommand, stopInstance } from './desktop/commands';
import { detachSelf } from './desktop/detach';
import { runDesktop, type DesktopFlowOptions, type StartOutcome } from './desktop/flow';
import { defaultDesktopHooks, type DesktopHooks } from './desktop/hooks';
import { appDir, initRefusal, installedCopy } from './desktop/install';
import { desktopLogFile } from './desktop/logs';
import { initProject, isProject } from './init';
import { detectRunningInstance, listInstances } from './instance';
import { openBrowser } from './open';
import { canonicalRoot, isStoreError } from './paths';
import { agentStartLine, stopSignals, userShellQuote } from './platform';
import { AlreadyRunningError, DEFAULT_HOST, DEFAULT_PORT, StartupError, startServer } from './server';
import { TERMINAL_OFF_REASON } from './terminal/config';
import type { ProjectInfo } from '../shared/types';

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_ALREADY_RUNNING = 3;
/** Repeated stop signals within this window count as one (see createSignalHandler). */
export const DUPLICATE_SIGNAL_MS = 1000;

export type Command = 'start' | 'init' | 'list' | 'stop' | 'check' | 'update' | 'uninstall' | 'help' | 'version';

/** Commands only as the first word (a folder of that name is `./init`, spec §5.1). */
const COMMAND_WORDS: readonly Command[] = ['init', 'list', 'stop', 'check', 'update', 'uninstall'];

export interface CliOptions {
  command: Command;
  /** Project folder (start / init / stop); `.` when none was given. */
  path: string;
  /** *(installers)* Whether a path was given (the no-path rules of spec §5.1). */
  pathGiven: boolean;
  /** *(installers)* `--desktop`: the launchers' start (spec §14.5); implies --open unless --no-open. */
  desktop: boolean;
  /** *(installers)* `--detach` (POSIX launchers, internal): re-spawn detached, exit 0. */
  detach: boolean;
  /** *(installers)* `stop --all`. */
  all: boolean;
  /** *(installers)* `stop --all --app-under <dir>`. */
  appUnder?: string;
  /** *(installers)* `uninstall --yes`. */
  yes: boolean;
  /** *(installers)* `update`: now (no flag), `--on`, `--off`, `--auto` (internal). */
  updateMode: 'now' | 'on' | 'off' | 'auto';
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
  halugraph [path] [options]        initialize (if needed) and start the server for the project at path;
                                    without a path: the project this folder is in, else choose a folder
                                    ("halugraph ." makes this folder a project)
  halugraph init [path] [--name N] [--description D]
                                    initialize a project only (no server)
  halugraph list [--json]           list running halugraph servers
  halugraph stop [path]             stop the server of the project at path (without a path: the project this
                                    folder is in)
  halugraph stop --all [--app-under <dir>]
                                    stop every running halugraph server (only those running from inside <dir>)
  halugraph check [--json]          what halugraph needs on this computer, and what is missing
  halugraph update [--on | --off]   update an installed halugraph now, or turn automatic updates on / off
  halugraph uninstall [--yes]       remove an installed halugraph (your projects stay)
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
  --desktop             what the desktop icon passes: choose a folder, open the browser, show errors in a window,
                        stop after 30 minutes without use

Environment:
  HALUGRAPH_HOME        registry of running servers (default ~/.halugraph)
  HALUGRAPH_PORT        default port (counts as explicit)
  HALUGRAPH_PREVIEW_PORT  preview port (like --preview-port)
  HALUGRAPH_POLL        1 / 0: force polling on / off (like --poll / --no-poll)
  HALUGRAPH_UI_DIR      UI build folder (like --ui-dir)
  HALUGRAPH_MAX_ATTACHMENT_MB  attachment size limit (like --max-attachment-mb)
  HALUGRAPH_NO_TERMINAL 1: no terminals (like --no-terminal)
  HALUGRAPH_NO_UPDATE   1: no automatic update check (installed copies)

Exit codes: 0 stopped normally · 1 usage or startup error (also: no folder chosen, check found a required tool
missing, update failed) · 3 already running for this project.`;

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
        desktop: { type: 'boolean' },
        detach: { type: 'boolean' },
        all: { type: 'boolean' },
        'app-under': { type: 'string' },
        yes: { type: 'boolean' },
        on: { type: 'boolean' },
        off: { type: 'boolean' },
        auto: { type: 'boolean' },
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
  if ((COMMAND_WORDS as readonly string[]).includes(positionals[0])) {
    command = positionals[0] as Command;
    rest = positionals.slice(1);
  } else if (positionals.length === 1 && (positionals[0] === 'help' || positionals[0] === 'version')) {
    // `halugraph help` would otherwise create and start a project folder named "help" (use ./help for that)
    command = positionals[0];
    rest = [];
  }
  if (command === 'list' && rest.length) throw new UsageError('list takes no path');
  for (const c of ['check', 'update', 'uninstall'] as const) if (command === c && rest.length) throw new UsageError(`${c} takes no path`);
  // *(installers)* flags of one command only
  const only: [keyof typeof values, Command[]][] = [
    ['desktop', ['start']],
    ['detach', ['start']],
    ['all', ['stop']],
    ['app-under', ['stop']],
    ['yes', ['uninstall']],
    ['on', ['update']],
    ['off', ['update']],
    ['auto', ['update']],
  ];
  for (const [flag, commands] of only) {
    if (values[flag] !== undefined && !commands.includes(command)) throw new UsageError(`--${String(flag)} works only with: halugraph ${commands[0] === 'start' ? '[path]' : commands[0]}`);
  }
  if (values['app-under'] !== undefined && !values.all) throw new UsageError('--app-under needs --all (halugraph stop --all --app-under <dir>)');
  if (values.all && rest.length) throw new UsageError('stop takes a path or --all, not both');
  if ([values.on, values.off, values.auto].filter(Boolean).length > 1) throw new UsageError('update takes one of --on, --off');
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

  const desktop = values.desktop ?? false;
  const options: CliOptions = {
    command,
    path: rest[0] ?? '.',
    pathGiven: rest.length > 0,
    desktop,
    detach: values.detach ?? false,
    all: values.all ?? false,
    yes: values.yes ?? false,
    updateMode: values.on ? 'on' : values.off ? 'off' : values.auto ? 'auto' : 'now',
    port,
    explicitPort,
    host: values.host?.trim() || DEFAULT_HOST,
    // --desktop means --open (spec §14.5); --no-open still wins (tests)
    open: values['no-open'] ? false : values.open || desktop ? true : isTTY,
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
  if (values['app-under'] !== undefined) options.appUnder = values['app-under'];
  return options;
}

/**
 * *(installers)* What the CLI reaches beyond its arguments — injected by the in-process tests (`main(argv, io, deps)`);
 * every field defaults to the real thing.
 */
export interface CliDeps {
  /** The updater, the dependency report, the start page (`desktop/hooks.ts`). */
  hooks?: DesktopHooks;
  /** The environment (default `process.env`; the desktop flow removes the activation token and sets PATH in it). */
  env?: NodeJS.ProcessEnv;
  /** The folder the no-path rules look at (default `process.cwd()`). */
  cwd?: string;
  platform?: NodeJS.Platform;
  /** The app folder (default `appDir()`). */
  appDir?: string;
  now?: () => number;
  /** Opens the browser (default `openBrowser`). */
  open?: (url: string) => void;
  /** The desktop flow's dialogs, login shell, classify and start page (tests). */
  flow?: Partial<Pick<DesktopFlowOptions, 'pick' | 'confirm' | 'message' | 'loginPath' | 'classify' | 'git' | 'startPage'>>;
  /** `--detach` (default `detachSelf`). */
  detach?: (o: { argv: readonly string[]; logFile: string; env: NodeJS.ProcessEnv }) => number;
  /** `halugraph uninstall`'s uninstaller run (default: inherited stdio). */
  runUninstaller?: (command: string, args: string[]) => Promise<number>;
}

/** The resolved CliDeps of one run. */
interface Ctx {
  hooks: DesktopHooks;
  env: NodeJS.ProcessEnv;
  cwd: string;
  platform: NodeJS.Platform;
  appDir: () => string | undefined;
  now: () => number;
  open: (url: string) => void;
  deps: CliDeps;
}

function context(deps: CliDeps): Ctx {
  let app: string | undefined | null = deps.appDir ?? null;
  return {
    hooks: deps.hooks ?? defaultDesktopHooks(),
    env: deps.env ?? process.env,
    cwd: deps.cwd ?? process.cwd(),
    platform: deps.platform ?? process.platform,
    appDir: () => {
      if (app === null) {
        try {
          app = appDir();
        } catch {
          app = undefined;
        }
      }
      return app;
    },
    now: deps.now ?? Date.now,
    open: deps.open ?? ((url) => void openBrowser(url)),
    deps,
  };
}

/** The user's home folder and the desktop files of `<H>` (spec §14 notation). */
function desktopPaths(ctx: Ctx): { home: string; halugraphHome: string; logsDir: string; recentFile: string } {
  const ip = installPaths(ctx.platform, ctx.env);
  const home = ip?.userHome ?? os.homedir();
  const hh = ctx.env.HALUGRAPH_HOME ?? '';
  const h = ip?.home ?? (hh || path.join(home, '.halugraph'));
  return { home, halugraphHome: hh, logsDir: ip?.logsDir ?? path.join(h, 'desktop', 'logs'), recentFile: ip?.recentFile ?? path.join(h, 'desktop', 'recent.json') };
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

async function runInit(opts: CliOptions, io: CliIO, ctx: Ctx): Promise<number> {
  const root = canonicalRoot(path.resolve(ctx.cwd, opts.path));
  try {
    const wasProject = await isProject(root);
    // *(installers, spec §5.1)* never a new project inside an install folder or $HALUGRAPH_HOME
    const refused = wasProject ? null : await initRefusal(root, ctx.env.HALUGRAPH_HOME ?? '');
    if (refused) return reportError(new StartupError(refused, undefined, 'init-refused'), io);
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

async function runStop(opts: CliOptions, io: CliIO, ctx: Ctx): Promise<number> {
  if (opts.all) return runStopAll(opts.appUnder, io, { list: () => listInstances(), stop: (i) => stopInstance(i), platform: ctx.platform });
  let root: string;
  if (!opts.pathGiven && STOP_NO_PATH === 'project') {
    // *(installers, spec §5.1)* the project this folder is in — home and roots looked at too (stopping commits nothing)
    const found = await projectContaining(ctx.cwd, { home: desktopPaths(ctx).home, platform: ctx.platform, includeHomeAndRoot: true });
    if (!found) {
      io.err(DESKTOP_TEXT.stopNoProject);
      return EXIT_ERROR;
    }
    root = found;
  } else {
    root = canonicalRoot(path.resolve(ctx.cwd, opts.path));
  }
  const { running } = await detectRunningInstance(root);
  if (!running) {
    io.err(`halugraph: not running for ${root}`);
    return EXIT_ERROR;
  }
  const result = await stopInstance(running);
  if (result === 'stopped') {
    io.out(`halugraph: stopped ${root} (pid ${running.pid})`);
    return EXIT_OK;
  }
  io.err(result === 'timeout' ? `halugraph: ${root} did not stop within 5 s (pid ${running.pid})` : `halugraph: could not reach the server at ${running.url}: ${result.slice('unreachable: '.length)}`);
  return EXIT_ERROR;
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

/**
 * Start the server for `root` as `halugraph <root>` does (spec §5.1): the startup lines, the signal handlers, the
 * browser when `open`; for a server started from a terminal, the background update check after the lines (a desktop
 * start does it once the folder is chosen, §14.7). A startup error is printed here. Never throws.
 */
async function startProjectServer(opts: CliOptions, root: string, io: CliIO, ctx: Ctx, x: { open: boolean; desktop: boolean }): Promise<StartOutcome> {
  let server;
  try {
    server = await startServer({
      root,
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
      halugraphHome: ctx.env.HALUGRAPH_HOME ?? '',
      // *(installers, spec §14.5)* a desktop server stops itself after 30 minutes without use
      ...(x.desktop ? { idleStop: {} } : {}),
      log: io.err,
    });
  } catch (err) {
    if (err instanceof AlreadyRunningError) return { kind: 'running', url: err.url, message: err.message };
    reportError(err, io);
    const hint = err instanceof StartupError || isStoreError(err) ? err.hint : undefined;
    return {
      kind: 'error',
      error: err,
      message: (err as Error)?.message ?? String(err),
      ...(hint !== undefined ? { hint } : {}),
      gitMissing: err instanceof StartupError && err.code === 'git-missing',
    };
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
  if (x.open) ctx.open(server.url);
  if (!x.desktop) backgroundUpdate(ctx);
  const closed = server.closed.then(() => {
    for (const s of signals) process.off(s, onSignal);
    io.out('halugraph: stopped');
    return EXIT_OK;
  });
  return { kind: 'started', url: server.url, closed };
}

/**
 * *(installers, spec §14.7)* Spawn `update --auto` when this is an installed copy and an update check is due. Checkouts
 * never load the updater. Never throws, never waits.
 */
function backgroundUpdate(ctx: Ctx): void {
  void (async () => {
    const app = ctx.appDir();
    if (!app || !(await installedCopy(app))) return;
    await ctx.hooks.maybeStartBackgroundUpdate(app, ctx.env, ctx.now());
  })().catch(() => undefined);
}

/**
 * *(installers, spec §14.5 step 3)* Windows: an installed copy started from a terminal (`bin\halugraph.cmd`, Git
 * Bash's `bin/halugraph`) has no `HALUGRAPH_LAUNCHER`, which only `halugraph.exe` sets — so the picker and the dialogs
 * would fall back to PowerShell. Point it at `<B>\halugraph.exe` when that exists (the server's environment, as a
 * desktop start has it: its terminals inherit it). A set value, a checkout and other platforms are left alone.
 */
async function useInstalledLauncher(ctx: Ctx): Promise<void> {
  if (ctx.platform !== 'win32' || ctx.env.HALUGRAPH_LAUNCHER) return;
  const app = ctx.appDir();
  const copy = app ? await installedCopy(app).catch(() => null) : null;
  if (!copy) return;
  const exe = path.join(copy.base, 'halugraph.exe');
  if (fs.existsSync(exe)) ctx.env.HALUGRAPH_LAUNCHER = exe;
}

async function runStart(opts: CliOptions, io: CliIO, ctx: Ctx): Promise<number> {
  const startAndWait = async (root: string): Promise<number> => {
    const outcome = await startProjectServer(opts, root, io, ctx, { open: opts.open, desktop: false });
    if (outcome.kind === 'started') return outcome.closed;
    if (outcome.kind === 'running') {
      io.err(outcome.message);
      if (opts.open) ctx.open(outcome.url);
      return EXIT_ALREADY_RUNNING;
    }
    return EXIT_ERROR;
  };
  if (!opts.desktop && opts.pathGiven) return startAndWait(path.resolve(ctx.cwd, opts.path));
  const paths = desktopPaths(ctx);
  await useInstalledLauncher(ctx);
  if (!opts.desktop && NO_PATH_INSIDE_PROJECT === 'start') {
    // *(installers, spec §5.1)* without a path: the project this folder is in (never home or a root)
    const root = await projectContaining(ctx.cwd, { home: paths.home, platform: ctx.platform });
    if (root) return startAndWait(root);
  }
  return runDesktop({
    desktop: opts.desktop,
    ...(opts.desktop && opts.pathGiven ? { folder: canonicalRoot(path.resolve(ctx.cwd, opts.path)) } : {}),
    platform: ctx.platform,
    env: ctx.env as Record<string, string | undefined>,
    home: paths.home,
    halugraphHome: paths.halugraphHome,
    logsDir: paths.logsDir,
    recentFile: paths.recentFile,
    now: ctx.now,
    log: io.err,
    open: ctx.open,
    openBrowser: opts.open,
    start: (folder, so) => startProjectServer(opts, folder, io, ctx, { open: so.open, desktop: opts.desktop }),
    backgroundUpdate: () => backgroundUpdate(ctx),
    ...ctx.deps.flow,
  });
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

/** Run one command; resolves with the exit code (for `start`: once the server stopped). `deps`: tests. */
export async function main(argv: string[], io: CliIO = defaultIO, deps: CliDeps = {}): Promise<number> {
  const ctx = context(deps);
  let opts: CliOptions;
  try {
    opts = parseCli(argv, ctx.env, io.isTTY);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    io.err(`halugraph: ${err.message}`);
    io.err('Run "halugraph --help" for usage.');
    return EXIT_ERROR;
  }
  // *(installers, spec §14.4)* --detach (POSIX launchers): the same command again, detached, stdio on the day's log
  if (opts.command === 'start' && opts.detach && ctx.platform !== 'win32') {
    try {
      (deps.detach ?? ((o) => detachSelf(o)))({ argv, logFile: desktopLogFile(desktopPaths(ctx).logsDir, new Date(ctx.now())), env: ctx.env });
      return EXIT_OK;
    } catch (err) {
      return reportError(err, io);
    }
  }
  const commandDeps = () => ({ hooks: ctx.hooks, appDir: ctx.appDir() ?? '', platform: ctx.platform, env: ctx.env, now: ctx.now, ...(deps.runUninstaller ? { runUninstaller: deps.runUninstaller } : {}) });
  switch (opts.command) {
    case 'version':
      io.out(`halugraph ${HALUGRAPH_VERSION}`);
      return EXIT_OK;
    case 'help':
      io.out(HELP);
      return EXIT_OK;
    case 'init':
      return runInit(opts, io, ctx);
    case 'list':
      return runList(opts, io);
    case 'stop':
      return runStop(opts, io, ctx);
    case 'check':
      return runCheck(opts.json, io, commandDeps());
    case 'update':
      return runUpdateCommand(opts.updateMode, io, commandDeps());
    case 'uninstall':
      return runUninstall(opts.yes, io, commandDeps());
    case 'start':
      return runStart(opts, io, ctx);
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
