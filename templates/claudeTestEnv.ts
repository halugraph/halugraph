/**
 * *(plugins, spec §9.1)* The guarded world of every opt-in test that runs the REAL Claude Code: never a model, never the
 * runner's account, home, settings or temp folder.
 *
 *  - `claudeTestEnv({ base, home, … })`: the CLI's whole environment, built from an allow list — the `PATH` it needs
 *    (node's folder and the system's; Windows: the runner's PATH, Claude Code looks for Git Bash), the OS's own
 *    variables on Windows (`SystemRoot`, `ComSpec`, `PATHEXT`, `CLAUDE_CODE_GIT_BASH_PATH`), a scratch `HOME` /
 *    `USERPROFILE` with its XDG folders, `TMPDIR` (Windows: `TEMP`, `TMP`) under the test's `base`, `LANG`, `TERM`, a
 *    dummy `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL` on loopback (the fake API of `claudeFakeApi.ts`; a closed port when
 *    none is given — `runClaude` puts the fake API's there), `DISABLE_TELEMETRY` / `DISABLE_ERROR_REPORTING` /
 *    `DISABLE_AUTOUPDATER`, and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` (`quiet: false` drops it: no test of
 *    halugraph should — Claude Code with network access may otherwise contact Anthropic's non-model endpoints more
 *    than it needs, with the dummy key). Nothing else of the runner reaches the CLI: no `ANTHROPIC_*`, `AWS_*`, `GOOGLE_*`, `CLAUDE_CODE_USE_*`,
 *    `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CONFIG_DIR`, `OPENCODE_*`, proxy or `NODE_OPTIONS` — and `extra` may not add one
 *    either (`forbiddenClaudeVar`, a throw). Should a command the deny rules stop run anyway (a regression of Claude
 *    Code's matching, a run without a network namespace), it stays harmless: OpenCode's guards (`OPENCODE_GUARD_ENV`:
 *    its free model off), every config, sign-in, cache and install folder of such a program pinned to the scratch
 *    (`guardDirs`: `CODEX_HOME` — Codex's `auth.json` —, `NPM_CONFIG_PREFIX` / `NPM_CONFIG_CACHE`,
 *    `PLAYWRIGHT_BROWSERS_PATH`, `PIPX_HOME` / `PIPX_BIN_DIR`, `PIP_CACHE_DIR`, `UV_CACHE_DIR` / `UV_TOOL_DIR` /
 *    `UV_TOOL_BIN_DIR` / `UV_PYTHON_INSTALL_DIR`; on Windows also `APPDATA` / `LOCALAPPDATA` under the scratch home,
 *    else a tool asks the Windows API for the real profile), `PIP_CONFIG_FILE` = the null device,
 *    `PIP_REQUIRE_VIRTUALENV=1`, `PIP_NO_INDEX=1`, `UV_OFFLINE=1`; `extra` cannot loosen them (any `NPM_CONFIG_*`,
 *    `PIP_*`, `PIPX_*`, `UV_*`, `CODEX_*`, `OPENCODE_*` name, any letter case). `shims: <dir>` puts
 *    `installCommandShims`' folder first on the PATH.
 *  - `installCommandShims(dir)`: recording stand-ins for the programs a deny rule stops (`SHIMMED`: opencode, codex,
 *    claude, pip, pip3, pipx, uv, uvx, py) — a call is appended to `calls.log` and exits 1, nothing runs — and for
 *    npm / npx, which pass every call to the real ones except a global install or a browser download (recorded, exit
 *    1). They are `#!/bin/sh` scripts on every platform: on Windows Git Bash (Claude Code's Bash tool) finds a bare
 *    `pip` as `pip` or `pip.exe`, never `pip.cmd`; `.cmd` twins of the shimmed programs answer cmd.exe / PowerShell
 *    (there no npm / npx twin: Claude Code's PowerShell tool is allowed only the client, so an npm call is asked and
 *    `-p` declines it, and `NPM_CONFIG_PREFIX` still keeps a global install in the scratch). `resolveProgram(name)`:
 *    the CLI under test by absolute path (Windows: a `PATHEXT` program first), so a shim never stands in for it.
 *  - `claudeTestHome(base, { marketplaces?, trust? })`: a new scratch home per case — onboarding done, the given
 *    project folders trusted, and from `cloneMarketplaces` the marketplace clones with their registry
 *    (`installLocation` pointing at the copy) but no plugin cache and no user declaration of them (a computer where an
 *    earlier session cloned them). Copied with `testPlatform.ts`' `copyDir`, never `fs.cp`.
 *  - `cloneMarketplaces({ claude, base, marketplaces })`: `claude plugin marketplace add <repo>` (HTTPS) once per test
 *    file into a template home, optionally at a commit (`git fetch --depth 1` + `checkout --detach`). Only this and git
 *    reach the network: they clone from GitHub, and Claude Code may also contact Anthropic's non-model endpoints with
 *    the dummy key (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` keeps that to what it needs); the model address stays
 *    a closed loopback port.
 *  - `networkNamespace()` / `runClaudeIsolated(job, ns, scratch)`: a run inside an empty network namespace on Linux
 *    (`unshare -rn`, else `bwrap --unshare-net` — AppArmor may refuse the first), the fake API next to the CLI
 *    (`node claudeFakeApi.ts run <job>`), else in-process on loopback.
 *  - `processesWithMark(mark, rootPids)`, `CLAUDE_TEST_MARK`: processes a run left behind (Linux `/proc`, macOS
 *    `ps -E`, Windows the descendants of the CLI); `tempEntriesNamed(needle)`: what is left in the real temp folder.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPENCODE_GUARD_ENV } from '../src/cloud/testing/opencodeGuards';
import { runClaude, type ClaudeJob, type ClaudeRun } from './claudeFakeApi';
import { copyDir } from './testPlatform';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_API_SCRIPT = path.join(HERE, 'claudeFakeApi.ts');

/** Not a key: the base URL is always the fake API (or a closed port). */
export const FAKE_API_KEY = 'sk-ant-fake-halugraph-test';
/** A loopback port nothing listens on (discard): a run without the fake API reaches no model. */
export const CLOSED_BASE_URL = 'http://127.0.0.1:9';
/** The variable every process of a run inherits, so a test finds what it left behind. */
export const CLAUDE_TEST_MARK = 'HLG_CLAUDE_TEST_MARK';

/** Variables `extra` may not set: the guards, and every setting of the programs they guard (see the module header). */
const GUARD_PREFIXES = /^(NPM_CONFIG_|PIP_|PIPX_|UV_|CODEX_|PLAYWRIGHT_)/;
const GUARD_VARS = ['APPDATA', 'LOCALAPPDATA'];

/** The scratch folders a program the deny rules stop would use, should it run anyway: under the test's own folder. */
export interface GuardDirs {
  npmPrefix: string;
  npmCache: string;
  browsers: string;
  codexHome: string;
  pipxHome: string;
  pipxBin: string;
  pipCache: string;
  uvCache: string;
  uvTool: string;
  uvToolBin: string;
  uvPython: string;
}

/** `<base>/guard/<folder>` for each of `GuardDirs`. */
export function guardDirs(base: string): GuardDirs {
  const g = (name: string) => path.join(base, 'guard', name);
  return { npmPrefix: g('npm-prefix'), npmCache: g('npm-cache'), browsers: g('browsers'), codexHome: g('codex-home'), pipxHome: g('pipx-home'), pipxBin: g('pipx-bin'), pipCache: g('pip-cache'), uvCache: g('uv-cache'), uvTool: g('uv-tools'), uvToolBin: g('uv-tool-bin'), uvPython: g('uv-python') };
}

/**
 * Variables `extra` may never set: credentials, another provider, another config folder, the model address, an
 * OpenCode setting, a guard.
 */
export function forbiddenClaudeVar(name: string): boolean {
  const n = name.toUpperCase();
  return (
    /^(ANTHROPIC_|AWS_|GOOGLE_|GCLOUD_|CLOUDSDK_|CLOUD_ML_|VERTEX_|AZURE_|OPENAI_|CLAUDE_CODE_USE_|OPENCODE_)/.test(n) ||
    GUARD_PREFIXES.test(n) ||
    GUARD_VARS.includes(n) ||
    ['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_API_KEY_HELPER_TTL_MS', 'HOME', 'USERPROFILE', 'NODE_OPTIONS', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'].includes(n) ||
    /_API_KEY$|_AUTH_TOKEN$/.test(n)
  );
}

export interface ClaudeTestEnvOptions {
  /** The test's own temp folder: the CLI's temp folder goes under it (`<base>/tmp`). */
  base: string;
  /** The scratch home. */
  home: string;
  /** `ANTHROPIC_BASE_URL`: loopback only (default: a closed port; `runClaude` sets the fake API's). */
  baseUrl?: string;
  /** `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` (default true). */
  quiet?: boolean;
  /** Test-specific variables (`CLAUDE_CODE_SYNC_PLUGIN_INSTALL`, the mark …); never one `forbiddenClaudeVar` names. */
  extra?: Record<string, string>;
  /** The runner's environment, read only for Windows' basics and PATH (default `process.env`). */
  source?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** The node binary whose folder follows the shims on the PATH (default `process.execPath`). */
  execPath?: string;
  /** `installCommandShims(…).dir`: first on the PATH. */
  shims?: string;
}

/** The CLI's whole environment (see the module header). Throws on a forbidden `extra` or a non-loopback base URL. */
export function claudeTestEnv(o: ClaudeTestEnvOptions): Record<string, string> {
  const platform = o.platform ?? process.platform;
  const source = o.source ?? process.env;
  const win = platform === 'win32';
  const p = win ? path.win32 : path.posix;
  const baseUrl = o.baseUrl ?? CLOSED_BASE_URL;
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(baseUrl)) throw new Error(`claudeTestEnv: the model address must be the fake API on loopback, not ${baseUrl}`);
  for (const k of Object.keys(o.extra ?? {})) if (forbiddenClaudeVar(k)) throw new Error(`claudeTestEnv: ${k} may not reach the CLI`);
  const nodeDir = p.dirname(o.execPath ?? process.execPath);
  const tmp = path.join(o.base, 'tmp');
  const env: Record<string, string> = {
    PATH: [...(o.shims ? [o.shims] : []), ...(win ? [nodeDir, source.PATH ?? source.Path ?? ''] : [nodeDir, '/usr/bin', '/bin'])].join(win ? ';' : ':'),
    HOME: o.home,
    USERPROFILE: o.home,
    XDG_CONFIG_HOME: path.join(o.home, '.config'),
    XDG_DATA_HOME: path.join(o.home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(o.home, '.cache'),
    XDG_STATE_HOME: path.join(o.home, '.local', 'state'),
    TMPDIR: tmp,
    LANG: 'C.UTF-8',
    TERM: 'dumb',
    ANTHROPIC_API_KEY: FAKE_API_KEY,
    ANTHROPIC_BASE_URL: baseUrl,
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_AUTOUPDATER: '1',
  };
  if (o.quiet !== false) env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  const g = guardDirs(o.base);
  Object.assign(env, OPENCODE_GUARD_ENV, {
    CODEX_HOME: g.codexHome,
    NPM_CONFIG_PREFIX: g.npmPrefix,
    NPM_CONFIG_CACHE: g.npmCache,
    PLAYWRIGHT_BROWSERS_PATH: g.browsers,
    PIPX_HOME: g.pipxHome,
    PIPX_BIN_DIR: g.pipxBin,
    PIP_CACHE_DIR: g.pipCache,
    PIP_CONFIG_FILE: win ? 'nul' : '/dev/null',
    PIP_REQUIRE_VIRTUALENV: '1',
    PIP_NO_INDEX: '1',
    UV_CACHE_DIR: g.uvCache,
    UV_TOOL_DIR: g.uvTool,
    UV_TOOL_BIN_DIR: g.uvToolBin,
    UV_PYTHON_INSTALL_DIR: g.uvPython,
    UV_OFFLINE: '1',
  });
  if (win) {
    env.TEMP = tmp;
    env.TMP = tmp;
    env.APPDATA = path.join(o.home, 'AppData', 'Roaming');
    env.LOCALAPPDATA = path.join(o.home, 'AppData', 'Local');
    for (const k of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'ComSpec', 'COMSPEC', 'PATHEXT', 'CLAUDE_CODE_GIT_BASH_PATH']) if (source[k]) env[k] = source[k]!;
  }
  return { ...env, ...o.extra };
}

/** The programs a deny rule keeps from running that `installCommandShims` stands in for on every platform. */
export const SHIMMED: readonly string[] = ['opencode', 'codex', 'claude', 'pip', 'pip3', 'pipx', 'uv', 'uvx', 'py'];

/** POSIX single quotes. */
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The shim scripts by file name, on every platform: an extensionless sh script per `SHIMMED` program (records
 * `<name> <args>` into the log, exit 1) plus npm / npx, which `exec` the real ones unless the call is a global install
 * (`-g`, `--global`, `--location global` / `=global`) or a browser download (`exec` / npx with a `playwright` argument
 * and `install`) — no npm / npx shim when a real one is not given. On Windows (Git Bash runs the sh scripts; their
 * paths are written with `/`) also a `.cmd` per `SHIMMED` program for cmd.exe / PowerShell. Pure.
 */
export function shimScripts(platform: NodeJS.Platform, winLog: string, winReal: { npm: string; npx: string }): Record<string, string> {
  const out: Record<string, string> = {};
  const win = platform === 'win32';
  if (win) for (const name of SHIMMED) out[`${name}.cmd`] = `@echo off\r\necho %~n0 %*>>"${winLog}"\r\nexit /b 1\r\n`;
  // Git Bash takes a Windows path written with `/`
  const sh = (p: string) => (win ? p.replace(/\\/g, '/') : p);
  const log = sh(winLog);
  const real = { npm: sh(winReal.npm), npx: sh(winReal.npx) };
  const record = (name: string) => `printf '%s\\n' "${name} $*" >> ${sq(log)}\nexit 1\n`;
  for (const name of SHIMMED) out[name] = `#!/bin/sh\n# halugraph test shim (templates/claudeTestEnv.ts): a program a deny rule stops ran — record it, fail\n${record(name)}`;
  const scan = [
    'g=0; pw=0; inst=0; ex=0; prev=',
    'for a in "$@"; do',
    '  case "$a" in',
    '    -g|--global|--location=global) g=1 ;;',
    '    global) [ "$prev" = --location ] && g=1 ;;',
    '    install) inst=1 ;;',
    '    exec|x) ex=1 ;;',
    '    *playwright*) pw=1 ;;',
    '  esac',
    '  prev=$a',
    'done',
  ].join('\n');
  if (!real.npm || !real.npx) return out;
  out.npm = `#!/bin/sh\n# halugraph test shim: npm, except a global install or a browser download (recorded, fail)\n${scan}\nif [ $g = 1 ] || [ "$ex$pw$inst" = 111 ]; then\n  ${record('npm').replace('\nexit 1\n', '\n  exit 1\n')}fi\nexec ${sq(real.npm)} "$@"\n`;
  out.npx = `#!/bin/sh\n# halugraph test shim: npx, except a browser download (recorded, fail)\n${scan}\nif [ "$pw$inst" = 11 ]; then\n  ${record('npx').replace('\nexit 1\n', '\n  exit 1\n')}fi\nexec ${sq(real.npx)} "$@"\n`;
  return out;
}

/** Shims installed into a folder (`installCommandShims`). */
export interface CommandShims {
  /** The folder for `claudeTestEnv`'s `shims`. */
  dir: string;
  log: string;
  /** The recorded calls, `<program> <args>` each. */
  calls(): string[];
}

/** Write `shimScripts` into `<dir>/bin` (executable), the log beside it. */
export function installCommandShims(dir: string, platform: NodeJS.Platform = process.platform): CommandShims {
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'calls.log');
  fs.mkdirSync(bin, { recursive: true });
  const nodeDir = path.dirname(process.execPath);
  // the real npm / npx the sh shims pass to: Windows' Node ships them as sh scripts next to node.exe (else: no npm shim)
  const besideNode = (n: string) => (fs.existsSync(path.join(nodeDir, n)) ? path.join(nodeDir, n) : '');
  const real = platform === 'win32' ? { npm: besideNode('npm'), npx: besideNode('npx') } : { npm: resolveProgram('npm', [nodeDir, '/usr/bin', '/bin'].join(path.delimiter)), npx: resolveProgram('npx', [nodeDir, '/usr/bin', '/bin'].join(path.delimiter)) };
  for (const [name, text] of Object.entries(shimScripts(platform, log, real))) fs.writeFileSync(path.join(bin, name), text, { mode: 0o755 });
  return { dir: bin, log, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => l.trim()) : []) };
}

/** `name` as an absolute path: a path as it is (resolved), a bare name looked up in `envPath` (Windows: `PATHEXT`). */
export function resolveProgram(name: string, envPath = process.env.PATH ?? process.env.Path ?? ''): string {
  if (path.isAbsolute(name) || name.includes('/') || name.includes('\\')) return path.resolve(name);
  // Windows: a program Node can start (PATHEXT: claude.exe, claude.cmd) before an extensionless sh script of the same name
  const exts = process.platform === 'win32' ? [...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean), ''] : [''];
  for (const dir of envPath.split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // not here
      }
    }
  }
  throw new Error(`resolveProgram: ${name} not found on the PATH`);
}

/** Marketplace clones in a template home (`cloneMarketplaces`): the home and `repo → marketplace name`. */
export interface ClaudeMarketplaces {
  home: string;
  byRepo: Record<string, string>;
}

let homes = 0;

/** A new scratch home under `base` (see the module header). */
export async function claudeTestHome(base: string, opts: { marketplaces?: ClaudeMarketplaces; trust?: string[] } = {}): Promise<string> {
  let home: string;
  do home = path.join(base, `home-${++homes}`);
  while (fs.existsSync(home));
  fs.mkdirSync(home, { recursive: true });
  const json: Record<string, unknown> = { hasCompletedOnboarding: true };
  if (opts.trust?.length) json.projects = Object.fromEntries(opts.trust.flatMap((p) => [...new Set([p, p.replace(/\\/g, '/')])].map((k) => [k, { hasTrustDialogAccepted: true }])));
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify(json, null, 2));
  if (opts.marketplaces) {
    const from = path.join(opts.marketplaces.home, '.claude', 'plugins');
    const to = path.join(home, '.claude', 'plugins');
    copyDir(path.join(from, 'marketplaces'), path.join(to, 'marketplaces'));
    const registry = JSON.parse(fs.readFileSync(path.join(from, 'known_marketplaces.json'), 'utf8')) as Record<string, { installLocation?: string }>;
    for (const [name, entry] of Object.entries(registry)) entry.installLocation = path.join(to, 'marketplaces', name);
    fs.writeFileSync(path.join(to, 'known_marketplaces.json'), JSON.stringify(registry, null, 2));
  }
  return home;
}

/** Clone marketplaces once into a template home under `base` (network: GitHub, see the module header). */
export async function cloneMarketplaces(o: { claude: string; base: string; marketplaces: { repo: string; commit?: string }[] }): Promise<ClaudeMarketplaces> {
  const home = await claudeTestHome(o.base);
  const env = claudeTestEnv({ base: o.base, home, extra: { CLAUDE_CODE_PLUGIN_PREFER_HTTPS: '1', GIT_TERMINAL_PROMPT: '0' } });
  const windowsShell = process.platform === 'win32' && !/\.exe$/i.test(o.claude);
  for (const m of o.marketplaces) {
    const r = spawnSync(o.claude, ['plugin', 'marketplace', 'add', m.repo], { cwd: o.base, env, encoding: 'utf8', timeout: 300_000, shell: windowsShell, windowsHide: true });
    if (r.status !== 0) throw new Error(`claude plugin marketplace add ${m.repo}: ${r.status} ${r.stderr}${r.stdout}`);
  }
  const plugins = path.join(home, '.claude', 'plugins');
  const registry = JSON.parse(fs.readFileSync(path.join(plugins, 'known_marketplaces.json'), 'utf8')) as Record<string, { source?: { repo?: string } }>;
  const byRepo: Record<string, string> = {};
  for (const [name, entry] of Object.entries(registry)) if (entry.source?.repo) byRepo[entry.source.repo] = name;
  for (const m of o.marketplaces) {
    const name = byRepo[m.repo];
    if (!name) throw new Error(`cloneMarketplaces: ${m.repo} is not in the registry: ${JSON.stringify(registry)}`);
    if (!m.commit) continue;
    const dir = path.join(plugins, 'marketplaces', name);
    for (const args of [['fetch', '--quiet', '--depth', '1', 'origin', m.commit], ['checkout', '--quiet', '--detach', m.commit]]) {
      const r = spawnSync('git', args, { cwd: dir, env, encoding: 'utf8', timeout: 300_000, windowsHide: true });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')} in ${dir}: ${r.stderr}`);
    }
  }
  // `marketplace add` also declares the marketplace in the user's settings: a computer where a session cloned it has none
  const settings = path.join(home, '.claude', 'settings.json');
  if (fs.existsSync(settings)) {
    const s = JSON.parse(fs.readFileSync(settings, 'utf8')) as Record<string, unknown>;
    delete s.extraKnownMarketplaces;
    fs.writeFileSync(settings, JSON.stringify(s, null, 2));
  }
  return { home, byRepo };
}

/** An empty network namespace for a CLI and the fake API next to it (Linux), or why there is none. */
export function networkNamespace(): { prefix: string[] } | { why: string } {
  if (process.platform !== 'linux') return { why: `${process.platform} has no network namespace: a scratch home, no credentials and a loopback base URL` };
  for (const prefix of [
    ['unshare', '-rn', '--fork', '--pid', '--kill-child'],
    ['bwrap', '--unshare-net', '--unshare-pid', '--die-with-parent', '--dev-bind', '/', '/', '--proc', '/proc'],
  ]) {
    if (spawnSync(prefix[0], [...prefix.slice(1), 'true'], { timeout: 20_000 }).status === 0) return { prefix };
  }
  return { why: 'neither unshare -rn nor bwrap --unshare-net works here: a scratch home, no credentials and a loopback base URL' };
}

/**
 * One run of the CLI against a fresh fake API: inside the namespace (the fake API runs there too, as
 * `node claudeFakeApi.ts run <job>`; `scratch` is a new folder for the job files), else in-process on loopback.
 */
export async function runClaudeIsolated(job: ClaudeJob, ns: { prefix: string[] } | { why: string }, scratch: string): Promise<ClaudeRun> {
  if ('why' in ns) return runClaude(job);
  fs.mkdirSync(scratch, { recursive: true });
  const out = path.join(scratch, 'run.json');
  const file = path.join(scratch, 'job.json');
  fs.writeFileSync(file, JSON.stringify({ ...job, out }));
  const strip = (process.features as { typescript?: unknown }).typescript ? [] : ['--experimental-strip-types'];
  const r = spawnSync(ns.prefix[0], [...ns.prefix.slice(1), process.execPath, ...strip, FAKE_API_SCRIPT, 'run', file], { encoding: 'utf8', timeout: (job.timeoutMs ?? 120_000) + 60_000 });
  if (r.status !== 0 || !fs.existsSync(out)) throw new Error(`${ns.prefix[0]} (${r.status}): ${r.stderr}`);
  return JSON.parse(fs.readFileSync(out, 'utf8')) as ClaudeRun;
}

/** Processes still running that carry `mark` in `CLAUDE_TEST_MARK` (Windows: `rootPids` and their descendants). */
export function processesWithMark(mark: string, rootPids: number[]): string[] {
  if (process.platform === 'linux') {
    const out: string[] = [];
    for (const pid of fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
      try {
        if (!fs.readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0').includes(`${CLAUDE_TEST_MARK}=${mark}`)) continue;
        if (/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'latin1'))) continue; // a zombie is gone
        out.push(`${pid}: ${fs.readFileSync(`/proc/${pid}/cmdline`, 'latin1').split('\0').join(' ')}`);
      } catch {
        // gone meanwhile, or not ours to read
      }
    }
    return out;
  }
  if (process.platform === 'win32') {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress'], { encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    const all = JSON.parse(r.stdout) as { ProcessId: number; ParentProcessId: number; CommandLine: string | null }[];
    const tree = new Set(rootPids);
    for (let grew = true; grew; ) {
      grew = false;
      for (const p of all) if (tree.has(p.ParentProcessId) && !tree.has(p.ProcessId)) (tree.add(p.ProcessId), (grew = true));
    }
    return all.filter((p) => tree.has(p.ProcessId)).map((p) => `${p.ProcessId}: ${p.CommandLine ?? ''}`);
  }
  return spawnSync('ps', ['-E', '-ww', '-A', '-o', 'pid=,command='], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.includes(`${CLAUDE_TEST_MARK}=${mark}`));
}

/**
 * Entries of the real temp folder, and of each folder in it, whose name contains `needle`: a CLI that keeps its own
 * temp files under the system temp folder (Claude Code: `<tmp>/claude-<uid>/<project path as a name>/`) leaves them there.
 */
export function tempEntriesNamed(needle: string, root = os.tmpdir()): string[] {
  const out: string[] = [];
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.includes(needle)) out.push(e.name);
    if (!e.isDirectory()) continue;
    let children: string[] = [];
    try {
      children = fs.readdirSync(path.join(root, e.name));
    } catch {
      continue; // not ours to read
    }
    for (const c of children) if (c.includes(needle)) out.push(`${e.name}/${c}`);
  }
  return out.sort();
}
