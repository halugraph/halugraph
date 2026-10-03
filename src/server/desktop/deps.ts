/**
 * The dependency report (spec §14.2; installers): what halugraph needs on this computer — `halugraph check`, `GET
 * /api/dependencies` and the Welcome card all show `dependencyReport()`; `formatReport` is `halugraph check`'s text.
 *
 * The four checks (the rows and their words come from `dependencyRow` / `reportDetail` in `src/shared/desktop.ts`):
 * - **node**: `process.versions.node` (major ≥ `NODE_MIN_MAJOR`; else `old`).
 * - **git**: `git --version` through `findExecutable` (the PATH of the report's environment). On macOS a git at an
 *   Apple stub path (`/usr/bin/git`) is run only after `xcode-select -p` exits 0 — the stub would pop up the Command
 *   Line Tools installer. On Windows Git Bash must be found too (`findGitBash`, spec §10), else the row is `missing`
 *   with the problem `gitBashMissing`.
 * - **python**: the first of `$HALUGRAPH_PYTHON`, `python3`, `python` and (Windows) `py -3` that runs `-S -c
 *   PYTHON_PROBE` with exit 0 within 5 s — the order and the test of `tools/cmd/halugraph-client` (§10 Launchers), so
 *   a Microsoft Store stub (exit 9009, nothing printed) is skipped. The probe also prints the version: a candidate that
 *   prints one and exits 1 is older than 3.8 (`old`, when no later one passes). macOS `/usr/bin/python3` is guarded by
 *   `xcode-select -p` like git (one question per report).
 * - **agents**: `detectAgent` (§11.6) for `claude`, `codex`, `opencode`; the row is `ok` when one is found, its
 *   `found` names them with their versions (`Claude Code 2.1.76, Codex 0.159.3`). OpenCode's own problems stay in the
 *   Agent panel.
 *
 * Every probe is a process with `windowsHide`, stdin closed and a limit (5 s), killed with its process tree at the
 * limit (POSIX: its process group; Windows: `taskkill /T /F`) — a closed server leaves nothing running. A `.cmd` /
 * `.bat` shim on Windows runs through cmd.exe (`PYTHON_PROBE` has no `"` or `%`). Nothing here downloads or installs
 * anything (§14.2: every link opens the official page).
 *
 * Tests inject the platform, the environment, the clock, the running Node version, the probe runner, the agent check,
 * the Git Bash lookup and the macOS stub paths; the Windows and macOS rules run on every OS.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import type { DependencyReport, DependencyRow } from '../../shared/api';
import {
  DESKTOP_TEXT,
  NODE_MIN_MAJOR,
  dependencyRow,
  fillText,
  osOf,
  reportDetail,
  reportLine,
  type DesktopOs,
} from '../../shared/desktop';
import { quoteCmd } from '../../shared/shellCommands';
import type { AgentCli, AgentCliInfo } from '../../shared/types';
import { AGENT_CLIS, AGENT_NAMES, detectAgent as realDetectAgent, findExecutable, type DetectOptions } from '../terminal/agents';
import { findGitBash } from '../terminal/shells';

/** How long one probe may take (spec §14.2: the Python probe's 5 s; the same for git and xcode-select). */
export const PROBE_TIMEOUT_MS = 5000;
/** At most this much of a probe's stdout is kept. */
const STDOUT_CAP = 16 * 1024;

/**
 * The Python check (spec §14.2): exit 0 only for 3.8 or newer, as `tools/cmd/halugraph-client`'s probe; it also
 * prints the version (`3.12.4`), so an older one can be named. No `"` and no `%`, so it survives a cmd.exe line.
 */
export const PYTHON_PROBE = "import sys; sys.stdout.write('.'.join(map(str, sys.version_info[:3]))); sys.exit(0 if sys.version_info[:2] >= (3, 8) else 1)";

/** Apple's stubs that offer to install the Command Line Tools when run without them (spec §14.2). */
export const XCODE_GUARDED: readonly string[] = ['/usr/bin/git', '/usr/bin/python3'];
const XCODE_SELECT = '/usr/bin/xcode-select';

// ---------------------------------------------------------------------------
// running a probe
// ---------------------------------------------------------------------------

export interface ProbeResult {
  /** The exit code; null when it could not start or was killed. */
  code: number | null;
  /** stdout (capped; stderr is drained and dropped). */
  stdout: string;
  timedOut: boolean;
  /** Why it could not be started (ENOENT, EACCES, …). */
  error?: string;
}

export interface ProbeOptions {
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Tests: kill the probe when this settles (an injected limit that fires after an event, never a duration). */
  killWhen?: () => Promise<void>;
}

export type ProbeRunner = (file: string, args: readonly string[], opts: ProbeOptions) => Promise<ProbeResult>;

const isBatchFile = (file: string) => /\.(cmd|bat)$/i.test(file);

/** Kill a probe and its children: POSIX its process group, Windows its tree. Never throws. */
function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // the group is gone
  }
}

/**
 * Run `file args…` with stdin closed and `windowsHide`, read its stdout, and resolve when it exits (or with
 * `timedOut` once the limit killed it and its children). Never rejects. On Windows a `.cmd` / `.bat` runs through
 * cmd.exe with each word quoted (`quoteCmd`); POSIX runs it in its own process group, killed as a whole.
 */
export function runProbe(file: string, args: readonly string[], opts: ProbeOptions): Promise<ProbeResult> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      if (process.platform === 'win32' && isBatchFile(file)) {
        const line = [file, ...args].map(quoteCmd).join(' ');
        child = spawn(opts.env.ComSpec || process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
          env: opts.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          windowsVerbatimArguments: true,
        });
      } else {
        child = spawn(file, [...args], { env: opts.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
      }
    } catch (err) {
      resolve({ code: null, stdout: '', timedOut: false, error: (err as Error).message });
      return;
    }
    let stdout = '';
    let settled = false;
    let exitCode: number | null = null;
    let drain: ReturnType<typeof setTimeout> | undefined;
    child.stdout!.on('data', (d: Buffer) => {
      if (stdout.length < STDOUT_CAP) stdout += d.toString('utf8').slice(0, STDOUT_CAP - stdout.length);
    });
    child.stderr!.resume();
    const finish = (result: Omit<ProbeResult, 'stdout'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drain);
      child.stdout!.destroy();
      child.stderr!.destroy();
      resolve({ stdout, ...result });
    };
    const kill = () => {
      if (settled) return;
      killTree(child);
      finish({ code: null, timedOut: true });
    };
    const timer = setTimeout(kill, opts.timeoutMs);
    if (opts.killWhen) void opts.killWhen().then(kill, kill);
    child.once('error', (err) => finish({ code: null, timedOut: false, error: err.message }));
    child.once('exit', (code) => {
      exitCode = code;
      // an exited probe must not leave children behind (POSIX: its group); they may also hold the pipes open
      if (process.platform !== 'win32') killTree(child);
      drain = setTimeout(() => finish({ code: exitCode, timedOut: false }), 200);
    });
    child.once('close', () => finish({ code: exitCode ?? child.exitCode, timedOut: false }));
  });
}

// ---------------------------------------------------------------------------
// the report
// ---------------------------------------------------------------------------

export interface DependencyReportOptions {
  /** Default `process.platform`. */
  platform?: NodeJS.Platform;
  /** Default `process.env` (with `--desktop`: after the login shell's PATH was merged in, spec §14.5). */
  env?: NodeJS.ProcessEnv;
  /** Milliseconds since the epoch, for `checkedAt` (default `Date.now`). */
  now?: () => number;
  /** Tests: the running Node's version (default `process.versions.node`). */
  nodeVersion?: string;
  /** Tests: runs one probe (default `runProbe`). */
  run?: ProbeRunner;
  /** Tests: one agent's detection (default `detectAgent` of `terminal/agents.ts`). */
  detectAgent?: (id: AgentCli, opts: DetectOptions) => Promise<AgentCliInfo>;
  /** Tests (Windows rules): Git Bash's `bash.exe` for an environment, or null (default `findGitBash`). */
  gitBash?: (env: NodeJS.ProcessEnv) => string | null;
  /** Tests (macOS rules): the `xcode-select` to ask, and the stub paths it guards (`XCODE_GUARDED`). */
  xcodeSelect?: string;
  xcodeGuarded?: readonly string[];
  /** One probe's limit (default `PROBE_TIMEOUT_MS`). */
  timeoutMs?: number;
}

/** `git version 2.44.0` → `2.44.0`; `git version 2.39.5 (Apple Git-154)` → `2.39.5`. */
function gitVersion(stdout: string): string | null {
  const m = /^git version (\S+)/m.exec(stdout.trim());
  return m ? m[1] : null;
}

/** The version the Python probe printed (`3.12.4`), or null. */
function pythonVersion(stdout: string): string | null {
  const v = stdout.trim();
  return /^\d+\.\d+\.\d+$/.test(v) ? v : null;
}

function nodeRow(osName: DesktopOs, version: string): DependencyRow {
  const major = Number(/^v?(\d+)\./.exec(version)?.[1] ?? Number.NaN);
  return dependencyRow('node', osName, { status: Number.isFinite(major) && major >= NODE_MIN_MAJOR ? 'ok' : 'old', found: version });
}

/** The real Git Bash lookup with the report's environment. */
function defaultGitBash(env: NodeJS.ProcessEnv): string | null {
  return findGitBash({
    platform: 'win32',
    env,
    exists: (file) => {
      try {
        return fs.statSync(file).isFile();
      } catch {
        return false;
      }
    },
  });
}

/**
 * What halugraph needs on this computer (spec §14.2): the rows `node`, `git`, `python`, `agent` (in this order), `ok`
 * when every required row is ok, the OS the links were chosen for and the time of the check. Never rejects.
 */
export async function dependencyReport(opts: DependencyReportOptions = {}): Promise<DependencyReport> {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const osName = osOf(platform);
  const run = opts.run ?? runProbe;
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
  const guarded = opts.xcodeGuarded ?? XCODE_GUARDED;
  const probe = (file: string, args: readonly string[]) => run(file, args, { env, timeoutMs });

  // macOS: one `xcode-select -p` per report, asked only for a stub path
  let xcode: Promise<boolean> | null = null;
  const mayRun = (file: string): Promise<boolean> => {
    if (platform !== 'darwin' || !guarded.includes(file)) return Promise.resolve(true);
    xcode ??= probe(opts.xcodeSelect ?? XCODE_SELECT, ['-p']).then((r) => r.code === 0);
    return xcode;
  };

  const git = async (): Promise<DependencyRow> => {
    const file = await findExecutable('git', { env, platform });
    if (!file || !(await mayRun(file))) return dependencyRow('git', osName, { status: 'missing' });
    const out = await probe(file, ['--version']);
    const version = out.code === 0 ? gitVersion(out.stdout) : null;
    if (!version) return dependencyRow('git', osName, { status: 'missing' });
    if (platform === 'win32' && !(opts.gitBash ?? defaultGitBash)(env)) {
      return dependencyRow('git', osName, { status: 'missing', found: version, problem: DESKTOP_TEXT.gitBashMissing });
    }
    return dependencyRow('git', osName, { status: 'ok', found: version });
  };

  const python = async (): Promise<DependencyRow> => {
    const candidates: { name: string; pre: string[] }[] = [];
    const custom = env.HALUGRAPH_PYTHON;
    if (custom) candidates.push({ name: custom, pre: [] });
    candidates.push({ name: 'python3', pre: [] }, { name: 'python', pre: [] });
    if (platform === 'win32') candidates.push({ name: 'py', pre: ['-3'] });
    let older: string | null = null;
    for (const c of candidates) {
      const hasSep = platform === 'win32' ? /[\\/]/.test(c.name) : c.name.includes('/');
      const file = hasSep ? c.name : await findExecutable(c.name, { env, platform });
      if (!file || !(await mayRun(file))) continue;
      const out = await probe(file, [...c.pre, '-S', '-c', PYTHON_PROBE]);
      const version = pythonVersion(out.stdout);
      if (out.code === 0 && version) return dependencyRow('python', osName, { status: 'ok', found: version });
      if (out.code === 1 && version && older === null) older = version;
    }
    return older ? dependencyRow('python', osName, { status: 'old', found: older }) : dependencyRow('python', osName, { status: 'missing' });
  };

  const agents = async (): Promise<DependencyRow> => {
    const detect = opts.detectAgent ?? realDetectAgent;
    const infos = await Promise.all(AGENT_CLIS.map((id) => detect(id, { env, platform }).catch((): AgentCliInfo => ({ id, found: false }))));
    const found = infos.filter((i) => i.found).map((i) => (i.version ? `${AGENT_NAMES[i.id]} ${i.version}` : AGENT_NAMES[i.id]));
    return found.length ? dependencyRow('agent', osName, { status: 'ok', found: found.join(', ') }) : dependencyRow('agent', osName, { status: 'missing' });
  };

  const rows = [nodeRow(osName, opts.nodeVersion ?? process.versions.node), ...(await Promise.all([git(), python(), agents()]))];
  return {
    rows,
    ok: rows.filter((r) => r.required).every((r) => r.status === 'ok'),
    os: osName,
    checkedAt: new Date((opts.now ?? Date.now)()).toISOString(),
  };
}

/**
 * `halugraph check`'s text (spec §14.2): the first line (`reportInstalled` / `reportInstalledOff` for an installed
 * copy, `reportNotInstalled` with `<app>` otherwise), one `reportLine` per row, `reportFooter`. Lines joined by LF, no
 * final newline (the CLI's `io.out` adds it).
 */
export function formatReport(report: DependencyReport, info: { release: string; appDir: string; install: { base: string; autoUpdate: boolean } | null }): string {
  const first = info.install
    ? fillText(info.install.autoUpdate ? DESKTOP_TEXT.reportInstalled : DESKTOP_TEXT.reportInstalledOff, { R: info.release, B: info.install.base })
    : fillText(DESKTOP_TEXT.reportNotInstalled, { R: info.release, app: info.appDir });
  return [first, ...report.rows.map((r) => reportLine(r.status, r.label, reportDetail(r))), DESKTOP_TEXT.reportFooter].join('\n');
}
