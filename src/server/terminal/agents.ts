/**
 * Agent launcher (M5, spec §11): which agent CLIs (`claude`, `codex`) are on the SERVER's PATH, their
 * versions, and the command that starts one inside a terminal session.
 *
 *  - Detection (`findExecutable`) is a PATH lookup like the shell's: POSIX — the first executable regular
 *    file `<dir>/<name>` over the absolute PATH entries (relative / empty entries are skipped: the server's
 *    working directory is arbitrary); Windows — `where`-like: each PATH entry (split at `;` outside double
 *    quotes, quotes dropped, `%VAR%` expanded) tried with each PATHEXT extension in order (default
 *    `.COM;.EXE;.BAT;.CMD`), matched without regard to case and reported with the file's real spelling. The native installs are `claude.exe` /
 *    `codex.exe`; npm installs `codex.cmd` (+ an extensionless sh shim for Git Bash and a `.ps1`).
 *    An extensionless file is never a match on Windows (cmd / PowerShell cannot run it).
 *  - Version (`probeVersion`): `<cli> --version` with a short timeout (5 s), stdin closed, output capped at
 *    64 KB. A `.cmd` / `.bat` runs through `cmd.exe /d /s /c` (Node refuses to spawn batch files directly).
 *    On timeout the whole tree dies: POSIX — the process group (the probe runs detached); Windows —
 *    `taskkill /T /F`. The probe settles on `exit`, never waits for pipes a grandchild still holds; after
 *    an exit (POSIX) only the process group is killed — the reaped pid itself may already be reused.
 *  - Parsing (`parseAgentVersion`): Claude Code prints `2.1.285 (Claude Code)`. Codex prints
 *    `codex-cli X.Y.Z` (the current Rust CLI); a bare `0.1.…` is the obsolete 2025 TypeScript CLI (reads
 *    codex.md, not AGENTS.md; no sandbox) → `outdated: true`.
 *  - `AgentDetector` caches the result for ~10 s and shares one probe between concurrent callers.
 *    `HALUGRAPH_AGENT_PATH` (tests: the e2e harness's fake CLIs) replaces PATH for the lookup only.
 *  - `agentLaunchCommand`: the line typed into the session's shell — `claude "Read AGENTS.md and strictly
 *    follow it."` — quoted for that shell (double quotes when the text is literal inside them there, else
 *    shared/shellCommands.ts). On Windows the program word avoids known traps: PowerShell + an npm `.cmd`
 *    install types `codex.cmd` (the `.ps1` shim next to it fails under the default execution policy); Git
 *    Bash + a `.cmd` types the plain name when npm's extensionless sh shim is next to it, else
 *    `cmd //c codex.cmd` (bash does not use PATHEXT, and bash starting a `.cmd` whose folder has a space
 *    fails: cmd.exe strips the quotes around the path — both measured on real Windows).
 *  - *(M7, spec §13.4)* Hosted mode: the Codex line gains `--sandbox danger-full-access` (`codexArgs` =
 *    `CODEX_HOSTED_SANDBOX_ARGS`; the container is the sandbox) unless `codex_sandbox: native`, and the detector's
 *    `codexLoginHint` gives a found Codex the hint `codex login --device-auth` while `codexAuthFile(env)`
 *    (`$CODEX_HOME/auth.json`, else `~/.codex/auth.json`) is missing — a plain `codex login` cannot call back.
 *  - `agentLauncher()` — a `TerminalRoutePlugin` (routes.ts) adding `GET /api/agents/available[?refresh=1]`
 *    and `POST /api/agents/launch {agent, cols, rows}` behind the terminal guard (TCP only + token). Launch
 *    → `TerminalManager.createSession({kind: 'agent', agent, title, cols, rows, initialCommand})`, where
 *    `initialCommand` is computed for the shell the session really runs; 409 when the CLI is missing or
 *    outdated (re-checked without the cache first, so a CLI installed a moment ago counts).
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Request, Router } from 'express';
import type { AgentLaunchRequest, AgentLaunchResponse, AgentsAvailableResponse } from '../../shared/api';
import { quoteCmd, quotePosix, quotePowerShell } from '../../shared/shellCommands';
import type { AgentCli, AgentCliInfo, TerminalInfo, TerminalShellKind } from '../../shared/types';
import { StoreError } from '../paths';
import { AGENT_PROMPT } from '../platform';
import type { TerminalRoutePlugin } from './routes';
import { MAX_TERMINAL_SIZE, type CreateSessionOptions } from './sessions';
import type { ResolvedShell } from './shells';

/** The agent CLIs, in the order the launcher lists them. */
export const AGENT_CLIS: readonly AgentCli[] = ['claude', 'codex'];

export const AGENT_NAMES: Record<AgentCli, string> = { claude: 'Claude Code', codex: 'Codex' };

export const CLAUDE_INSTALL_HINT =
  'Install Claude Code (https://docs.anthropic.com/en/docs/claude-code/setup), e.g. `npm install -g @anthropic-ai/claude-code`. ' +
  'Still not found afterwards? Restart halugraph from a new terminal, so it sees the new PATH.';
export const CODEX_INSTALL_HINT =
  'Install Codex: `npm i -g @openai/codex@latest` (https://developers.openai.com/codex/cli). ' +
  'Still not found afterwards? Restart halugraph from a new terminal, so it sees the new PATH.';
export const CODEX_OUTDATED_HINT =
  'This is the obsolete 2025 Codex CLI (it reads codex.md, not AGENTS.md, and has no sandbox). Update it: `npm i -g @openai/codex@latest`.';

/** *(M7)* Hosted mode without Codex's own sandbox (`codex_sandbox: none`, spec §13.4): the container is the sandbox. */
export const CODEX_HOSTED_SANDBOX_ARGS: readonly string[] = ['--sandbox', 'danger-full-access'];
/** *(M7)* The Codex card's hint in hosted mode while Codex has no login (`codexAuthFile` missing). */
export const CODEX_DEVICE_AUTH_HINT =
  'Sign in to Codex first: run `codex login --device-auth` in a terminal tab (turn on device-code login in ChatGPT\'s settings first), or `codex login --with-api-key`. ' +
  'A plain `codex login` cannot work here: its sign-in page calls back to your own computer.';

/** *(M7)* Where Codex keeps its login: `$CODEX_HOME/auth.json`, else `~/.codex/auth.json`; null without a home folder. */
export function codexAuthFile(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | null {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const codexHome = envValue(env, 'CODEX_HOME', platform);
  if (codexHome) return p.join(codexHome, 'auth.json');
  const home = platform === 'win32' ? envValue(env, 'USERPROFILE', platform) || envValue(env, 'HOME', platform) : env.HOME;
  return home ? p.join(home, '.codex', 'auth.json') : null;
}

/**
 * Environment variable: a PATH used only to FIND the agent CLIs (the shells keep the real PATH). The e2e
 * harness sets it to its folder of fake CLIs, so a test can make `claude` missing although a real one is
 * installed further down PATH. Unset in normal use.
 */
export const AGENT_PATH_VAR = 'HALUGRAPH_AGENT_PATH';

/** Default time `<cli> --version` may take. */
export const VERSION_TIMEOUT_MS = 5000;
/** How long a detection result is reused. */
export const DETECT_TTL_MS = 10_000;
const OUTPUT_CAP = 64 * 1024;
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

// ---------------------------------------------------------------------------
// PATH lookup
// ---------------------------------------------------------------------------

/** An environment variable by name — case-insensitively on Windows (`Path`, `PATH`). */
export function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== 'win32') return env[name];
  if (env[name] !== undefined) return env[name];
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) if (key.toLowerCase() === lower) return env[key];
  return undefined;
}

/**
 * Split a Windows PATH at the `;` outside double quotes, dropping the quotes (like cmd.exe / `where`: a
 * quoted entry may contain `;`; an unbalanced quote runs to the end).
 */
function splitWindowsPath(raw: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  for (const ch of raw) {
    if (ch === '"') quoted = !quoted;
    else if (ch === ';' && !quoted) {
      parts.push(current);
      current = '';
    } else current += ch;
  }
  parts.push(current);
  return parts;
}

/** The PATH entries to search, in order (see the module header). */
export function pathEntries(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string[] {
  const raw = envValue(env, 'PATH', platform) ?? '';
  const out: string[] = [];
  for (let entry of platform === 'win32' ? splitWindowsPath(raw) : raw.split(':')) {
    if (platform === 'win32') {
      entry = entry.trim();
      entry = entry.replace(/%([^%;]+)%/g, (m, name: string) => envValue(env, name, platform) ?? m);
      if (!path.win32.isAbsolute(entry)) continue; // `C:x` is relative to that drive's current folder
    } else if (!entry.startsWith('/')) {
      continue;
    }
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

/** PATHEXT as a list of lower-case extensions with their dot (Windows). */
export function pathExtensions(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = 'win32'): string[] {
  const raw = envValue(env, 'PATHEXT', platform);
  const list = (raw && raw.trim() ? raw : DEFAULT_PATHEXT)
    .split(';')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e !== '')
    .map((e) => (e.startsWith('.') ? e : `.${e}`));
  return [...new Set(list)];
}

/** Join a PATH entry and a file name with the entry's own separator style. */
function joinEntry(dir: string, name: string): string {
  const sep = dir.includes('\\') ? '\\' : '/';
  return dir.endsWith('/') || dir.endsWith('\\') ? `${dir}${name}` : `${dir}${sep}${name}`;
}

async function isExecutableFile(file: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const st = await fsp.stat(file);
    if (!st.isFile()) return false;
    if (platform === 'win32') return true;
    await fsp.access(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await fsp.readdir(dir);
  } catch {
    return [];
  }
}

/**
 * The absolute path `name` resolves to on the PATH of `env`, or null. `platform` selects the rules
 * (Windows rules also run on POSIX, for tests).
 */
export async function findExecutable(name: string, opts: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}): Promise<string | null> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  if (!name || /[\\/]/.test(name)) return null;
  const dirs = pathEntries(env, platform);
  if (platform !== 'win32') {
    for (const dir of dirs) {
      const file = joinEntry(dir, name);
      if (await isExecutableFile(file, platform)) return file;
    }
    return null;
  }
  const exts = pathExtensions(env, platform);
  for (const dir of dirs) {
    const entries = await listDir(dir);
    if (entries.length === 0) continue;
    const byLower = new Map<string, string>();
    for (const e of entries) if (!byLower.has(e.toLowerCase())) byLower.set(e.toLowerCase(), e);
    for (const ext of exts) {
      const real = byLower.get(`${name.toLowerCase()}${ext}`);
      if (!real) continue;
      const file = joinEntry(dir, real);
      if (await isExecutableFile(file, platform)) return file;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// --version
// ---------------------------------------------------------------------------

export interface VersionOutput {
  /** stdout + stderr (capped). */
  output: string;
  code: number | null;
  timedOut: boolean;
  /** Spawning failed (ENOENT, EACCES, …). */
  error?: string;
}

/** Remove ANSI escape sequences (colours, OSC titles) from CLI output. */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g, '');
}

function isBatchFile(file: string): boolean {
  return /\.(cmd|bat)$/i.test(file);
}

/**
 * Kill a probe's tree. `exited`: the child already exited and was reaped — its pid may belong to another
 * process by now, so only its process group (a pgid stays reserved while members live) is signalled.
 */
function killTree(pid: number | undefined, exited = false): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    if (exited) return; // the group is empty: nothing left behind
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

/**
 * Run `<file> --version` (see the module header). Never rejects; never leaves a process behind after
 * a timeout.
 */
export function probeVersion(file: string, opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}): Promise<VersionOutput> {
  const timeoutMs = opts.timeoutMs ?? VERSION_TIMEOUT_MS;
  const env = { ...(opts.env ?? process.env), NO_COLOR: '1', CI: '1' };
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      if (process.platform === 'win32' && isBatchFile(file)) {
        child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoteCmd(file)} --version"`], {
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          windowsVerbatimArguments: true,
        });
      } else {
        child = spawn(file, ['--version'], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
      }
    } catch (err) {
      resolve({ output: '', code: null, timedOut: false, error: (err as Error).message });
      return;
    }
    let output = '';
    let settled = false;
    const onData = (d: Buffer) => {
      if (output.length < OUTPUT_CAP) output += d.toString('utf8').slice(0, OUTPUT_CAP - output.length);
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    const finish = (result: Omit<VersionOutput, 'output'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // a grandchild may still hold the pipes: stop listening, never wait for them
      child.stdout!.destroy();
      child.stderr!.destroy();
      resolve({ output, ...result });
    };
    const timer = setTimeout(() => {
      killTree(child.pid);
      finish({ code: null, timedOut: true });
    }, timeoutMs);
    child.once('error', (err) => finish({ code: null, timedOut: false, error: err.message }));
    child.once('exit', (code) => {
      // give the pipes a moment to deliver what was written right before exiting
      setTimeout(() => finish({ code, timedOut: false }), 50);
      // an exited CLI must not leave children behind either (POSIX: its process group)
      if (process.platform !== 'win32') killTree(child.pid, true);
    });
  });
}

/** A semantic version (captured without its `v`). */
const SEMVER = String.raw`v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)`;
/**
 * The shapes in which Claude Code's `--version` presents its version, most specific first: `X.Y.Z (Claude
 * Code)`, `Claude Code X.Y.Z`, or a line that is just a version — never any number inside an error message
 * (`Node.js v16.20.2 …`).
 */
const CLAUDE_VERSION_SHAPES = [
  new RegExp(String.raw`(?<![\w.])${SEMVER}\s*\(Claude Code\)`, 'i'),
  new RegExp(String.raw`\bclaude[- ]code\s+${SEMVER}(?![\w.])`, 'i'),
  new RegExp(String.raw`^${SEMVER}$`),
];

/** The version (and for Codex, whether it is the obsolete CLI) in `<cli> --version` output. */
export function parseAgentVersion(agent: AgentCli, output: string): { version?: string; outdated?: boolean } {
  const lines = stripAnsi(output)
    .split(/\r?\n|\r/)
    .map((l) => l.trim())
    .filter((l) => l !== '');
  if (agent === 'codex') {
    for (const line of lines) {
      const m = /^codex(?:-cli)?\s+v?(\d+\.\d+\.\d+\S*)/i.exec(line);
      if (m) return { version: m[1], outdated: false };
    }
    for (const line of lines) {
      const m = /^v?(\d+\.\d+\.\d+\S*)$/.exec(line);
      if (m) return { version: m[1], outdated: /^0\.1\./.test(m[1]) };
    }
    return {};
  }
  for (const shape of CLAUDE_VERSION_SHAPES) {
    for (const line of lines) {
      const m = shape.exec(line);
      if (m) return { version: m[1] };
    }
  }
  return {};
}

export interface DetectOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  /** Replaces `probeVersion` (tests). */
  probe?: (file: string, opts: { timeoutMs: number; env: NodeJS.ProcessEnv }) => Promise<VersionOutput>;
  /** *(M7)* Hosted mode: a found, current Codex without a login gets `CODEX_DEVICE_AUTH_HINT`. */
  codexLoginHint?: boolean;
}

/** Find one agent CLI and read its version. */
export async function detectAgent(agent: AgentCli, opts: DetectOptions = {}): Promise<AgentCliInfo> {
  const env = opts.env ?? process.env;
  const agentPath = env[AGENT_PATH_VAR];
  const searchEnv = agentPath === undefined ? env : { PATH: agentPath, PATHEXT: envValue(env, 'PATHEXT', opts.platform ?? process.platform) };
  const file = await findExecutable(agent, { env: searchEnv, platform: opts.platform });
  if (!file) return { id: agent, found: false, hint: agent === 'claude' ? CLAUDE_INSTALL_HINT : CODEX_INSTALL_HINT };
  const out = await (opts.probe ?? probeVersion)(file, { timeoutMs: opts.timeoutMs ?? VERSION_TIMEOUT_MS, env });
  const parsed = parseAgentVersion(agent, out.output);
  const info: AgentCliInfo = { id: agent, found: true, path: file };
  if (parsed.version) info.version = parsed.version;
  if (parsed.outdated) {
    info.outdated = true;
    info.hint = CODEX_OUTDATED_HINT;
  } else if (!parsed.version) {
    const why = out.timedOut ? `\`${agent} --version\` did not answer within ${Math.round((opts.timeoutMs ?? VERSION_TIMEOUT_MS) / 1000)} s` : out.error ? `\`${agent} --version\` failed: ${out.error}` : `\`${agent} --version\` printed no version`;
    info.hint = `${why}. It may still work — try it in a terminal.`;
  }
  if (agent === 'codex' && opts.codexLoginHint && !info.outdated) {
    const auth = codexAuthFile(env, opts.platform ?? process.platform);
    if (!auth || !fs.existsSync(auth)) info.hint = info.hint ? `${info.hint} ${CODEX_DEVICE_AUTH_HINT}` : CODEX_DEVICE_AUTH_HINT;
  }
  return info;
}

/** Detection of every agent CLI, cached (see the module header). */
export class AgentDetector {
  private cached: { at: number; agents: AgentCliInfo[] } | null = null;
  private inflight: Promise<AgentCliInfo[]> | null = null;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(private readonly opts: DetectOptions & { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = opts.ttlMs ?? DETECT_TTL_MS;
    this.now = opts.now ?? (() => performance.now());
  }

  /** Every agent CLI (cached for `ttlMs`; `refresh` forces a new look). */
  async available(refresh = false): Promise<AgentCliInfo[]> {
    if (!refresh && this.cached && this.now() - this.cached.at < this.ttlMs) return this.cached.agents;
    if (this.inflight) return this.inflight;
    const run = Promise.all(AGENT_CLIS.map((a) => detectAgent(a, this.opts)));
    this.inflight = run;
    try {
      const agents = await run;
      this.cached = { at: this.now(), agents };
      return agents;
    } finally {
      if (this.inflight === run) this.inflight = null;
    }
  }

  /** One agent CLI. */
  async get(agent: AgentCli, refresh = false): Promise<AgentCliInfo> {
    return (await this.available(refresh)).find((a) => a.id === agent)!;
  }
}

// ---------------------------------------------------------------------------
// the launch command
// ---------------------------------------------------------------------------

type ShellFamily = 'posix' | 'gitbash' | 'cmd' | 'powershell';

/** The quoting family of a session shell (`default` → POSIX, or PowerShell on a Windows server). */
export function shellFamily(shell: TerminalShellKind, platform: NodeJS.Platform = process.platform): ShellFamily {
  switch (shell) {
    case 'gitbash':
      return 'gitbash';
    case 'cmd':
      return 'cmd';
    case 'powershell':
    case 'pwsh':
      return 'powershell';
    case 'default':
      return platform === 'win32' ? 'powershell' : 'posix';
    default:
      return 'posix';
  }
}

/**
 * Quote one argument for a shell: double quotes when the text is literal inside them in that shell
 * (what a person would type), else the shell's own quoting from shared/shellCommands.ts.
 */
export function quoteArgFor(shell: TerminalShellKind, value: string, platform: NodeJS.Platform = process.platform): string {
  const family = shellFamily(shell, platform);
  const plain = /^[A-Za-z0-9_\-./:@+=,]+$/.test(value);
  if (plain) return value;
  switch (family) {
    case 'cmd':
      return quoteCmd(value);
    case 'powershell':
      return /^[^"$`“”„\u0000-\u001f]*$/.test(value) ? `"${value}"` : quotePowerShell(value);
    default:
      return /^[^"$`\\!\u0000-\u001f]*$/.test(value) ? `"${value}"` : quotePosix(value);
  }
}

/**
 * The program to type for an agent CLI found at `file` (see the module header): the plain name, or
 * `<name>.cmd` / `cmd //c <name>.cmd` where the plain name would fail on Windows.
 */
export function programWord(agent: AgentCli, shell: TerminalShellKind, file: string | undefined, platform: NodeJS.Platform = process.platform, exists: (p: string) => boolean = fs.existsSync): string {
  if (platform !== 'win32' || !file) return agent;
  const m = /\.(cmd|bat)$/i.exec(file);
  if (!m) return agent;
  const family = shellFamily(shell, platform);
  const withExt = `${agent}.${m[1].toLowerCase()}`;
  if (family === 'powershell') return withExt;
  // Git Bash: the sh shim npm writes next to the .cmd; else the .cmd through cmd.exe — bash starting a .cmd
  // itself breaks when its folder has a space (cmd.exe strips the quotes of the path; measured on Windows)
  if (family === 'gitbash') return exists(file.slice(0, -m[0].length)) ? agent : `cmd //c ${withExt}`;
  return agent;
}

/** The line typed into the session's shell to start the agent (no line ending); `args` go before the prompt. */
export function agentLaunchCommand(
  agent: AgentCli,
  shell: TerminalShellKind,
  file?: string,
  platform: NodeJS.Platform = process.platform,
  exists?: (p: string) => boolean,
  args: readonly string[] = [],
): string {
  return [programWord(agent, shell, file, platform, exists), ...args.map((a) => quoteArgFor(shell, a, platform)), quoteArgFor(shell, AGENT_PROMPT, platform)].join(' ');
}

// ---------------------------------------------------------------------------
// routes
// ---------------------------------------------------------------------------

export interface AgentRoutesDeps {
  detector: AgentDetector;
  /** The terminal manager's session factory (`TerminalManager.createSession`). */
  createSession: (opts: CreateSessionOptions) => Promise<TerminalInfo> | TerminalInfo;
  platform?: NodeJS.Platform;
  /** *(M7)* Extra arguments of the Codex line (hosted mode: `CODEX_HOSTED_SANDBOX_ARGS`). */
  codexArgs?: readonly string[];
}

/** A launch accepts exactly the sizes a session accepts (sessions.ts: 1…MAX_TERMINAL_SIZE for both). */
export const MAX_TERMINAL_COLS = MAX_TERMINAL_SIZE;
export const MAX_TERMINAL_ROWS = MAX_TERMINAL_SIZE;

function isAgentCli(v: unknown): v is AgentCli {
  return typeof v === 'string' && (AGENT_CLIS as readonly string[]).includes(v);
}

function sizeField(body: Record<string, unknown>, field: 'cols' | 'rows', max: number): number {
  const v = body[field];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max) {
    throw new StoreError(400, `"${field}" must be a whole number between 1 and ${max}`, `Send the terminal size in characters, e.g. {"cols": 80, "rows": 24}.`);
  }
  return v;
}

/** Validate a POST /api/agents/launch body. */
export function parseLaunchRequest(body: unknown): AgentLaunchRequest {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new StoreError(400, 'the request body must be a JSON object', 'Send {"agent": "claude" | "codex", "cols": 80, "rows": 24}.');
  }
  const b = body as Record<string, unknown>;
  if (!isAgentCli(b.agent)) throw new StoreError(400, `"agent" must be one of ${AGENT_CLIS.join(', ')}`, 'Send {"agent": "claude"} or {"agent": "codex"}.');
  return { agent: b.agent, cols: sizeField(b, 'cols', MAX_TERMINAL_COLS), rows: sizeField(b, 'rows', MAX_TERMINAL_ROWS) };
}

function wantsRefresh(req: Request): boolean {
  const v = req.query.refresh;
  return v === '1' || v === 'true' || v === '';
}

/**
 * `GET <router>/available[?refresh=1]` and `POST <router>/launch` on `router` (mounted at `/api/agents`,
 * behind the terminal guard — see `agentLauncher`).
 */
export function registerAgentRoutes(router: Router, deps: AgentRoutesDeps): Router {
  router.get('/available', async (req, res, next) => {
    try {
      const body: AgentsAvailableResponse = { agents: await deps.detector.available(wantsRefresh(req)) };
      res.set('Cache-Control', 'no-store').json(body);
    } catch (err) {
      next(err);
    }
  });
  router.post('/launch', async (req, res, next) => {
    try {
      const request = parseLaunchRequest(req.body);
      let info = await deps.detector.get(request.agent);
      if (!info.found || info.outdated) info = await deps.detector.get(request.agent, true);
      const name = AGENT_NAMES[request.agent];
      if (!info.found) throw new StoreError(409, `${name} (\`${request.agent}\`) was not found on the PATH of the halugraph server`, info.hint);
      if (info.outdated) throw new StoreError(409, `${name} ${info.version ?? ''} at ${info.path} is outdated`.replace(/\s+/g, ' '), info.hint);
      const platform = deps.platform ?? process.platform;
      const terminal = await deps.createSession({
        kind: 'agent',
        agent: request.agent,
        title: name,
        cols: request.cols,
        rows: request.rows,
        // typed into the shell the session really runs (resolved by the terminal manager)
        initialCommand: (shell: ResolvedShell) => agentLaunchCommand(request.agent, shell.kind, info.path, platform, undefined, request.agent === 'codex' ? (deps.codexArgs ?? []) : []),
      });
      const body: AgentLaunchResponse = { terminal };
      res.json(body);
    } catch (err) {
      next(err);
    }
  });
  return router;
}

/**
 * The agent launcher as a terminal route plugin (routes.ts `TerminalRoutePlugin`): pass
 * `terminalPlugins: [agentLauncher()]` to the server. One detector (and its cache) per plugin.
 */
export function agentLauncher(opts: { detector?: AgentDetector; platform?: NodeJS.Platform; codexArgs?: readonly string[]; codexLoginHint?: boolean } = {}): TerminalRoutePlugin {
  const detector = opts.detector ?? new AgentDetector({ codexLoginHint: opts.codexLoginHint });
  return (agents, access) => {
    registerAgentRoutes(agents, { detector, platform: opts.platform, codexArgs: opts.codexArgs, createSession: (o) => access.manager.createSession(o) });
  };
}
