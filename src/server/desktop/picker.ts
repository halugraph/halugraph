/**
 * The folder picker of a desktop start (spec §14.5 step 3; installers), and the process runner the dialogs share.
 *
 * - **Builders** (pure, a `platform` argument, so every platform is tested everywhere): `pickerCommands` lists the
 *   pickers to try, in order —
 *   - Windows: `$HALUGRAPH_LAUNCHER --pick-folder --title <t> --start <dir>` when that is a `halugraph.exe`, then Windows
 *     PowerShell 5.1 with a **fixed** script sent as `-EncodedCommand` (`POWERSHELL_PICKER_SCRIPT`): the title and the
 *     start folder travel only in `HLG_TITLE` / `HLG_START` — PowerShell joins arguments into the command text, so a
 *     value there could run code;
 *   - macOS: `osascript … -- <prompt> <start>`, the values only as the run handler's `argv`;
 *   - Linux (any POSIX but macOS) when a display is reachable (`displayReachable`): `zenity`, then `kdialog`, plain
 *     arguments (never a shell).
 *   `HALUGRAPH_DIALOGS=none` (tests) turns them all off; `HALUGRAPH_DIALOGS=<program>` runs that program with
 *   `halugraph.exe`'s arguments instead (`programCommand`: a `.js` / `.mjs` / `.cjs` program runs with this Node).
 * - **The runner** (`runDialogProcess`): no shell, `windowsHide`, stdin ignored; for a picker it answers with the
 *   **first stdout line** as soon as it arrives and never waits for the program to exit (`halugraph.exe` takes seconds
 *   to tear its dialog down); a limit (`PICKER_LIMIT_MS`, injected in tests) kills a program that prints nothing.
 * - **The answer** (`pickFolder`): a line → the folder (`parsePickedLine`); exit 1 with nothing printed → a **cancel**,
 *   unless stderr says the program could not show anything (`UNAVAILABLE_STDERR_RE`: zenity / kdialog exit 1 without a
 *   display too, osascript says -1713 without a user session) → **unavailable**, as is a program that cannot be
 *   started, exits otherwise, or hits the limit. Unavailable tries the next picker.
 * - **The activation token** (`takeActivationToken`): a `.desktop` launch passes `XDG_ACTIVATION_TOKEN` /
 *   `DESKTOP_STARTUP_ID`; the server removes them from its own environment (terminals must not inherit them) and the
 *   first dialog process that starts gets them (a token is good for one window).
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import { PICKER_LIMIT_MS } from '../../shared/desktop';
import { pathFor } from '../paths';

/** One dialog program to try. */
export interface DialogCommand {
  /** Which backend (logs, answer rules). */
  backend: 'halugraph.exe' | 'powershell' | 'osascript' | 'zenity' | 'kdialog' | 'program';
  command: string;
  args: string[];
  /** Variables added to its environment (PowerShell: `HLG_*`). */
  env?: Record<string, string>;
}

/** Where the dialogs run: the platform and the server's environment. */
export interface DialogContext {
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  /** Whether a file exists (`$XDG_RUNTIME_DIR/wayland-0`; default `fs.existsSync`). */
  exists?: (file: string) => boolean;
}

/** stderr of a program that exited 1 because it could not show a window (zenity, kdialog, osascript -1713). */
export const UNAVAILABLE_STDERR_RE = /cannot open display|failed to open display|no display|-1713|no user interaction/i;

/** `HALUGRAPH_DIALOGS` (tests): `none` → no native dialogs; another value → that program; empty / unset → null. */
export function dialogsOverride(env: Readonly<Record<string, string | undefined>>): 'none' | { program: string } | null {
  const v = env.HALUGRAPH_DIALOGS;
  if (v === undefined || v === '') return null;
  return v.trim().toLowerCase() === 'none' ? 'none' : { program: v };
}

/** Spec §14.5: a display is reachable when `WAYLAND_DISPLAY` or `DISPLAY` is set, or `$XDG_RUNTIME_DIR/wayland-0` exists. */
export function displayReachable(env: Readonly<Record<string, string | undefined>>, exists: (file: string) => boolean = fs.existsSync): boolean {
  if (env.WAYLAND_DISPLAY || env.DISPLAY) return true;
  const run = env.XDG_RUNTIME_DIR;
  return typeof run === 'string' && run.startsWith('/') && exists(`${run.replace(/\/+$/, '')}/wayland-0`);
}

/** `HALUGRAPH_LAUNCHER` when it is a `halugraph.exe` (Windows: the dialog helper), else null. */
export function launcherExe(env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform): string | null {
  const launcher = env.HALUGRAPH_LAUNCHER;
  if (platform !== 'win32' || !launcher) return null;
  return pathFor('win32').basename(launcher).toLowerCase() === 'halugraph.exe' ? launcher : null;
}

/** `HALUGRAPH_DIALOGS=<program>` with `args`: a `.js` / `.mjs` / `.cjs` program runs with `node` (this Node). */
export function programCommand(program: string, args: string[], node: string = process.execPath): DialogCommand {
  if (/\.(?:m|c)?js$/i.test(program)) return { backend: 'program', command: node, args: [program, ...args] };
  return { backend: 'program', command: program, args };
}

/**
 * The picker of Windows PowerShell 5.1 (sent as `-EncodedCommand`; fixed text — the values come from `$env:HLG_TITLE`
 * and `$env:HLG_START`). The old `FolderBrowserDialog`, owned by an invisible top-most form; the folder on stdout as
 * UTF-8 + LF; exit 1 cancel, 2 failed (it fails in ConstrainedLanguage, for one).
 */
export const POWERSHELL_PICKER_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'try {',
  '  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false',
  '  Add-Type -AssemblyName System.Windows.Forms',
  '  [System.Windows.Forms.Application]::EnableVisualStyles()',
  '  $owner = New-Object System.Windows.Forms.Form',
  '  $owner.TopMost = $true',
  '  $owner.ShowInTaskbar = $false',
  '  $dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
  '  $dialog.Description = $env:HLG_TITLE',
  '  $dialog.ShowNewFolderButton = $true',
  '  if ($env:HLG_START) { $dialog.SelectedPath = $env:HLG_START }',
  '  $result = $dialog.ShowDialog($owner)',
  '  $owner.Dispose()',
  '  if ($result -eq [System.Windows.Forms.DialogResult]::OK) {',
  '    [Console]::Out.Write($dialog.SelectedPath + "`n")',
  '    [Console]::Out.Flush()',
  '    exit 0',
  '  }',
  '  exit 1',
  '} catch {',
  "  [Console]::Error.WriteLine('halugraph: the folder dialog failed: ' + $_.Exception.Message)",
  '  exit 2',
  '}',
].join('\n');

/** PowerShell's `-EncodedCommand`: base64 of the script as UTF-16LE. */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** The script of an `-EncodedCommand` value (tests). */
export function decodePowerShell(encoded: string): string {
  return Buffer.from(encoded, 'base64').toString('utf16le');
}

/** `powershell.exe -NoProfile -NonInteractive -STA -EncodedCommand <script>` with `env`. */
export function powerShellCommand(script: string, env: Record<string, string>): DialogCommand {
  return { backend: 'powershell', command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encodePowerShell(script)], env };
}

/** The osascript lines of the picker (spec §14.5 step 3), each passed with `-e`. */
const OSASCRIPT_PICKER = ['on run argv', 'activate', 'POSIX path of (choose folder with prompt (item 1 of argv) default location (POSIX file (item 2 of argv)))', 'end run'];

/** `osascript -e <line> … -- <argv…>`: the values only as the run handler's arguments. */
export function osascriptCommand(lines: readonly string[], argv: string[]): DialogCommand {
  return { backend: 'osascript', command: 'osascript', args: [...lines.flatMap((l) => ['-e', l]), '--', ...argv] };
}

/** Spec §14.5 step 3: the pickers to try, in order (empty: no native picker here). */
export function pickerCommands(ctx: DialogContext, o: { title: string; start: string }): DialogCommand[] {
  const override = dialogsOverride(ctx.env);
  const exeArgs = ['--pick-folder', '--title', o.title, '--start', o.start];
  if (override === 'none') return [];
  if (override) return [programCommand(override.program, exeArgs)];
  if (ctx.platform === 'win32') {
    const exe = launcherExe(ctx.env, ctx.platform);
    return [...(exe ? [{ backend: 'halugraph.exe' as const, command: exe, args: exeArgs }] : []), powerShellCommand(POWERSHELL_PICKER_SCRIPT, { HLG_TITLE: o.title, HLG_START: o.start })];
  }
  if (ctx.platform === 'darwin') return [osascriptCommand(OSASCRIPT_PICKER, [o.title, o.start])];
  if (!displayReachable(ctx.env, ctx.exists)) return [];
  const withSlash = o.start.endsWith('/') ? o.start : `${o.start}/`;
  return [
    { backend: 'zenity', command: 'zenity', args: ['--file-selection', '--directory', `--title=${o.title}`, `--filename=${withSlash}`] },
    { backend: 'kdialog', command: 'kdialog', args: ['--getexistingdirectory', o.start, '--title', o.title] },
  ];
}

/**
 * The folder in a picker's first line: a CR dropped; osascript's trailing `/` dropped (a root kept); null when it is
 * empty or not an absolute path by `platform`'s rules (a program printing something else).
 */
export function parsePickedLine(backend: DialogCommand['backend'], line: string, platform: NodeJS.Platform): string | null {
  let p = line.replace(/\r$/, '');
  if (backend === 'osascript' && p.length > 1) p = p.replace(/\/+$/, '');
  if (p === '' || !pathFor(platform).isAbsolute(p)) return null;
  if (platform === 'win32' && !/^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(p)) return null;
  return p;
}

// ---------------------------------------------------------------------------------------------------
// The activation token
// ---------------------------------------------------------------------------------------------------

/** The variables of a `.desktop` launch's activation token (Wayland, X11). */
export const ACTIVATION_VARS = ['XDG_ACTIVATION_TOKEN', 'DESKTOP_STARTUP_ID'] as const;

/** The token, for the first dialog process only. */
export interface ActivationToken {
  /** The token's variables for the next dialog process; `{}` once given away. */
  next(): Record<string, string>;
  /** That process could not be started: the next one gets the token. */
  giveBack(vars: Record<string, string>): void;
}

/** Take the token out of `env` (it is mutated: the server's own environment, which terminals inherit). */
export function takeActivationToken(env: Record<string, string | undefined>): ActivationToken {
  let vars: Record<string, string> = {};
  for (const key of ACTIVATION_VARS) {
    const v = env[key];
    if (typeof v === 'string' && v !== '') vars[key] = v;
    delete env[key];
  }
  return {
    next() {
      const out = vars;
      vars = {};
      return out;
    },
    giveBack(given) {
      if (Object.keys(given).length) vars = given;
    },
  };
}

// ---------------------------------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------------------------------

/** What happened to a dialog process. */
export interface DialogOutcome {
  /** It could not be started (`ENOENT`, …). */
  spawnError?: string;
  /** Its exit code (null: killed, still running after the first line, or never started). */
  code: number | null;
  /** The first stdout line (without CR / LF), or null when it printed none. */
  firstLine: string | null;
  /** Its stderr (the first 64 KiB). */
  stderr: string;
  /** Killed at the limit. */
  timedOut: boolean;
}

/** A limit timer: `start` arms it, the callback fires at the limit (tests fire it by hand). */
export interface LimitTimer {
  start(onLimit: () => void): { cancel(): void };
}

/** A limit of `ms` milliseconds (unref'd). */
export function msLimit(ms: number): LimitTimer {
  return {
    start(onLimit) {
      const t = setTimeout(onLimit, ms);
      t.unref();
      return { cancel: () => clearTimeout(t) };
    },
  };
}

export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface RunDialogOptions {
  /** The environment the process gets (its `env` and the token's variables are added). */
  env: Readonly<Record<string, string | undefined>>;
  /** Answer as soon as the first stdout line arrives (a picker), instead of at the exit (a confirm / message). */
  untilFirstLine: boolean;
  /** Default: `PICKER_LIMIT_MS`. */
  limit?: LimitTimer;
  token?: ActivationToken;
  spawn?: SpawnFn;
}

const STDERR_MAX = 64 * 1024;

/** Run one dialog program (see the module header). Never throws. */
export function runDialogProcess(cmd: DialogCommand, opts: RunDialogOptions): Promise<DialogOutcome> {
  const tokenVars = opts.token?.next() ?? {};
  const env: Record<string, string | undefined> = { ...opts.env };
  for (const key of ACTIVATION_VARS) delete env[key];
  Object.assign(env, tokenVars, cmd.env ?? {});
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    let child: ChildProcess;
    let timer: { cancel(): void } | null = null;
    const finish = (outcome: DialogOutcome): void => {
      if (done) return;
      done = true;
      timer?.cancel();
      resolve(outcome);
    };
    try {
      child = (opts.spawn ?? spawn)(cmd.command, cmd.args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      opts.token?.giveBack(tokenVars);
      finish({ spawnError: (err as Error).message, code: null, firstLine: null, stderr: '', timedOut: false });
      return;
    }
    child.on('error', (err) => {
      if (child.pid === undefined) opts.token?.giveBack(tokenVars);
      finish({ spawnError: err.message, code: null, firstLine: null, stderr, timedOut: false });
    });
    child.stderr?.setEncoding('utf8').on('data', (d: string) => {
      if (stderr.length < STDERR_MAX) stderr += d.slice(0, STDERR_MAX - stderr.length);
    });
    child.stdout?.setEncoding('utf8').on('data', (d: string) => {
      if (done) return;
      stdout += d;
      const nl = stdout.indexOf('\n');
      if (opts.untilFirstLine && nl >= 0 && stdout.slice(0, nl).replace(/\r$/, '') !== '') {
        // the answer: do not wait for the exit, and do not keep this process alive for it
        finish({ code: null, firstLine: stdout.slice(0, nl).replace(/\r$/, ''), stderr, timedOut: false });
        child.unref();
        for (const s of [child.stdout, child.stderr] as unknown as { unref?: () => void }[]) s?.unref?.();
      }
    });
    child.on('close', (code) => {
      const line = stdout.split('\n')[0].replace(/\r$/, '');
      finish({ code, firstLine: line === '' ? null : line, stderr, timedOut: false });
    });
    timer = (opts.limit ?? msLimit(PICKER_LIMIT_MS)).start(() => {
      if (done) return;
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
      finish({ code: null, firstLine: null, stderr, timedOut: true });
    });
  });
}

/** Why an outcome is not an answer (for the log). */
export function unavailableReason(cmd: DialogCommand, out: DialogOutcome): string {
  if (out.spawnError) return `cannot start ${cmd.command}: ${out.spawnError}`;
  if (out.timedOut) return `${cmd.backend} gave no answer in time`;
  const err = out.stderr.trim().split('\n').pop()?.trim();
  return `${cmd.backend} exited with code ${out.code}${err ? ` (${err})` : ''}`;
}

/** The result of the picker. */
export type PickResult =
  | { kind: 'picked'; path: string; backend: DialogCommand['backend'] }
  | { kind: 'cancel'; backend: DialogCommand['backend'] }
  /** No picker could show anything; `reasons` says why, one per program tried. */
  | { kind: 'unavailable'; reasons: string[] };

export interface PickOptions {
  /** The commands to try (default `pickerCommands`). */
  commands?: DialogCommand[];
  token?: ActivationToken;
  limit?: LimitTimer;
  spawn?: SpawnFn;
}

/** Spec §14.5 step 3: try each picker until one answers with a folder or a cancel. */
export async function pickFolder(ctx: DialogContext, o: { title: string; start: string }, opts: PickOptions = {}): Promise<PickResult> {
  const reasons: string[] = [];
  for (const cmd of opts.commands ?? pickerCommands(ctx, o)) {
    const out = await runDialogProcess(cmd, { env: ctx.env, untilFirstLine: true, limit: opts.limit, token: opts.token, spawn: opts.spawn });
    if (out.firstLine !== null && !out.timedOut && !out.spawnError) {
      const picked = parsePickedLine(cmd.backend, out.firstLine, ctx.platform);
      if (picked !== null) return { kind: 'picked', path: picked, backend: cmd.backend };
      reasons.push(`${cmd.backend} printed something that is not a folder path: ${JSON.stringify(out.firstLine.slice(0, 200))}`);
      continue;
    }
    if (!out.spawnError && !out.timedOut && out.code === 1 && out.firstLine === null && !UNAVAILABLE_STDERR_RE.test(out.stderr)) {
      return { kind: 'cancel', backend: cmd.backend };
    }
    reasons.push(unavailableReason(cmd, out));
  }
  return { kind: 'unavailable', reasons };
}
