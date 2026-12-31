/**
 * Agent launcher (spec §11): PATH lookup (POSIX and Windows rules — the Windows rules are simulated on
 * every OS and also run for real on Windows), `--version` probes with real processes (timeouts kill the
 * whole tree), version parsing, the launch command per shell (checked against real shells where the OS
 * has them) and the two routes.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import WebSocket from 'ws';
import { TERMINAL_TOKEN_HEADER, type AgentFilesInfo } from '../../shared/api';
import { makeRng } from '../../shared/testHelpers';
import type { AgentCli, AgentCliInfo, TerminalInfo, TerminalShellKind } from '../../shared/types';
import { HALUGRAPH_VERSION } from '../../shared/version';
import { StoreError, isStoreError } from '../paths';
import { AGENT_PROMPT } from '../platform';
import { startServer, type RunningServer } from '../server';
import { removeTree } from '../testSpawn';
import {
  AGENT_CLIS,
  AGENT_NAMES,
  AgentDetector,
  type AutoStartDeps,
  CLAUDE_INSTALL_HINT,
  CODEX_INSTALL_HINT,
  CODEX_DEVICE_AUTH_HINT,
  CODEX_HOSTED_SANDBOX_ARGS,
  CODEX_OUTDATED_HINT,
  OPENCODE_BROKEN_PATTERNS,
  OPENCODE_CHECKED_VERSIONS,
  OPENCODE_INSTALL_HINT,
  OPENCODE_NO_CONFIG_HINT,
  OPENCODE_NO_MODEL_HINT,
  OPENCODE_OUTDATED_HINT,
  OPENCODE_PROVIDER_KEY_VARS,
  OPENCODE_REINSTALL_HINT,
  OPENCODE_SIGN_IN_HINT,
  OPENCODE_TESTED_VERSION,
  PROMPT_ARGS,
  agentLauncher,
  codexAuthFile,
  compareVersions,
  opencodeAuthFile,
  opencodeBrokenInstall,
  opencodeModelSetUp,
  opencodeOlderHint,
  opencodePreviewHint,
  readTextFile,
  agentLaunchCommand,
  detectAgent,
  envValue,
  findExecutable,
  parseAgentVersion,
  parseLaunchRequest,
  pathEntries,
  pathExtensions,
  probeVersion,
  programWord,
  quoteArgFor,
  registerAgentRoutes,
  shellFamily,
  stripAnsi,
  HALUGRAPH_AI_LOCAL_REFUSAL,
  HALUGRAPH_AI_RESTART_REFUSAL,
  HALUGRAPH_AI_SHELL_REFUSAL,
  HALUGRAPH_AI_TERMINAL_TITLE,
  halugraphAiFilesReady,
  halugraphAiConfigLocal,
  halugraphAiConfigModels,
  halugraphAiLaunchCommand,
  halugraphAiModelRefusal,
  halugraphAiStart,
  type HalugraphAiDeps,
  type VersionOutput,
} from './agents';
import { aiOpencodeConfig, aiOpencodeLauncher } from '../../cloud/workspace/aiOpencode';
import type { OfferedAi } from '../../shared/offeredAgents';
import type { TerminalAccess } from './routes';
import type { CreateSessionOptions } from './sessions';
import { currentShellSystem, findGitBash, resolveShell, terminalEnv, type ResolvedShell } from './shells';

const WIN = process.platform === 'win32';
const tmpDirs: string[] = [];
async function tmp(prefix = 'hlg-agents-'): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
});

async function file(p: string, content = '', mode = 0o755): Promise<string> {
  await fsp.mkdir(path.dirname(p), { recursive: true });
  await fsp.writeFile(p, content, { mode });
  if (!WIN) await fsp.chmod(p, mode);
  return p;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * *(halugraph AI)* What the launcher card shows of a CLI's hints while halugraph AI is not chosen: `hint`, then
 * `modelHint` — the text a server before the split sent in `hint` alone (local mode reads exactly as before).
 */
function shownHint(info: AgentCliInfo): string | undefined {
  const parts = [info.hint, info.modelHint].filter((h): h is string => !!h);
  return parts.length ? parts.join(' ') : undefined;
}

async function until(fn: () => boolean, ms: number): Promise<boolean> {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return fn();
}

// ---------------------------------------------------------------------------

describe('(OpenCode) the checked versions (spec §11.6; the workspace image pin must be one of them)', () => {
  it('OPENCODE_CHECKED_VERSIONS are X.Y.Z, without duplicates; OPENCODE_TESTED_VERSION is the oldest of them', () => {
    expect(OPENCODE_CHECKED_VERSIONS.length).toBeGreaterThan(0);
    for (const v of OPENCODE_CHECKED_VERSIONS) expect(v).toMatch(/^\d+\.\d+\.\d+$/);
    expect(new Set(OPENCODE_CHECKED_VERSIONS).size).toBe(OPENCODE_CHECKED_VERSIONS.length);
    expect(OPENCODE_CHECKED_VERSIONS).toContain('1.18.34');
    const oldest = [...OPENCODE_CHECKED_VERSIONS].sort(compareVersions)[0];
    expect(OPENCODE_TESTED_VERSION).toBe(oldest);
    for (const v of OPENCODE_CHECKED_VERSIONS) expect(compareVersions(OPENCODE_TESTED_VERSION, v)).toBeLessThanOrEqual(0);
  });

  it.each([
    ['1.18.34', '1.18.34', 0],
    ['1.18.33', '1.18.34', -1],
    ['1.9.0', '1.18.0', -1],
    ['2.0.0', '1.99.99', 1],
    ['1.18.34-beta.1', '1.18.34', -1],
    ['1.18.34+build.5', '1.18.34', 0],
    ['10.0.0', '9.0.0', 1],
  ])('compareVersions(%s, %s) → %d (numeric parts; a pre-release sorts before its release)', (a, b, sign) => {
    expect(Math.sign(compareVersions(a, b))).toBe(sign);
    expect(Math.sign(compareVersions(b, a))).toBe(-sign || 0);
  });
});

describe('envValue / pathEntries / pathExtensions', () => {
  it('reads PATH case-insensitively on Windows only', () => {
    expect(envValue({ Path: 'a' }, 'PATH', 'win32')).toBe('a');
    expect(envValue({ PATH: 'b', Path: 'a' }, 'PATH', 'win32')).toBe('b');
    expect(envValue({ Path: 'a' }, 'PATH', 'linux')).toBeUndefined();
    expect(envValue({}, 'PATH', 'win32')).toBeUndefined();
  });

  it('POSIX: absolute entries only, in order, without duplicates (empty and relative entries are skipped)', () => {
    expect(pathEntries({ PATH: '/usr/bin::./bin:bin:/opt/my tools ✨:/usr/bin' }, 'linux')).toEqual(['/usr/bin', '/opt/my tools ✨']);
    expect(pathEntries({}, 'linux')).toEqual([]);
    expect(pathEntries({ PATH: '' }, 'darwin')).toEqual([]);
  });

  it('Windows: strips quotes, expands %VAR%, keeps drive and UNC paths, skips relative entries (also `C:x`)', () => {
    const env = { Path: '"C:\\Program Files\\nodejs";%USERPROFILE%\\.local\\bin;;.\\bin;\\rooted;C:relative;\\\\nas\\tools;%NOPE%\\x;C:/fwd', USERPROFILE: 'C:\\Users\\Ada Lovelace' };
    expect(pathEntries(env, 'win32')).toEqual(['C:\\Program Files\\nodejs', 'C:\\Users\\Ada Lovelace\\.local\\bin', '\\rooted', '\\\\nas\\tools', 'C:/fwd']);
  });

  it('PATHEXT: lower-cased, dotted, de-duplicated; missing or blank → the Windows default', () => {
    expect(pathExtensions({ PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.JS;.PS1' })).toEqual(['.com', '.exe', '.bat', '.cmd', '.vbs', '.js', '.ps1']);
    expect(pathExtensions({ PathExt: 'exe; .Cmd ;;.EXE' })).toEqual(['.exe', '.cmd']);
    expect(pathExtensions({})).toEqual(['.com', '.exe', '.bat', '.cmd']);
    expect(pathExtensions({ PATHEXT: '  ' })).toEqual(['.com', '.exe', '.bat', '.cmd']);
  });
});

describe('findExecutable — POSIX rules', () => {
  it.skipIf(WIN)('finds the first executable regular file along PATH (spaces and unicode in folder names)', async () => {
    const base = await tmp();
    const a = path.join(base, 'a dir ✨');
    const b = path.join(base, 'b');
    await file(path.join(a, 'claude'), 'x', 0o644); // not executable → skipped
    await fsp.mkdir(path.join(a, 'codex'), { recursive: true }); // a folder → skipped
    const claudeB = await file(path.join(b, 'claude'), '#!/bin/sh\n');
    const codexB = await file(path.join(b, 'codex'), '#!/bin/sh\n');
    const env = { PATH: `${a}:${b}` };
    expect(await findExecutable('claude', { env, platform: 'linux' })).toBe(claudeB);
    expect(await findExecutable('codex', { env, platform: 'linux' })).toBe(codexB);
    expect(await findExecutable('nope', { env, platform: 'linux' })).toBeNull();
    await fsp.chmod(path.join(a, 'claude'), 0o755);
    expect(await findExecutable('claude', { env, platform: 'linux' })).toBe(path.join(a, 'claude'));
  });

  it.skipIf(WIN)('follows symlinks (reports the link) and ignores dangling ones', async () => {
    const base = await tmp();
    const real = await file(path.join(base, 'real', 'claude-2.1.0'), '#!/bin/sh\n');
    await fsp.mkdir(path.join(base, 'bin'));
    await fsp.mkdir(path.join(base, 'dangling'));
    await fsp.symlink(path.join(base, 'missing'), path.join(base, 'dangling', 'claude'));
    await fsp.symlink(real, path.join(base, 'bin', 'claude'));
    const env = { PATH: `${path.join(base, 'dangling')}:${path.join(base, 'bin')}` };
    expect(await findExecutable('claude', { env, platform: 'linux' })).toBe(path.join(base, 'bin', 'claude'));
  });

  it('never resolves names with a path separator, empty names or an empty PATH', async () => {
    expect(await findExecutable('', { env: { PATH: '/usr/bin' } })).toBeNull();
    expect(await findExecutable('../claude', { env: { PATH: '/usr/bin' } })).toBeNull();
    expect(await findExecutable('a\\claude', { env: { PATH: 'C:\\x' }, platform: 'win32' })).toBeNull();
    expect(await findExecutable('claude', { env: {} })).toBeNull();
  });

  it('finds node itself on the real PATH of this machine', async () => {
    const found = await findExecutable('node');
    expect(found).not.toBeNull();
    expect(fs.statSync(found!).isFile()).toBe(true);
    expect(path.basename(found!).toLowerCase()).toBe(WIN ? 'node.exe' : 'node');
  });
});

describe('findExecutable — Windows rules (simulated on every OS)', () => {
  const win = (env: NodeJS.ProcessEnv) => ({ env, platform: 'win32' as const });

  it('tries each PATH entry with each PATHEXT extension in order: .exe before .cmd in one folder, an earlier folder first', async () => {
    const base = await tmp();
    const npm = path.join(base, 'npm global');
    const local = path.join(base, 'local ✨ bin');
    await file(path.join(npm, 'codex'), '#!/bin/sh\n'); // the sh shim: never a match on Windows
    await file(path.join(npm, 'codex.ps1'), '');
    const codexCmd = await file(path.join(npm, 'codex.cmd'), '@echo off\r\n');
    const claudeCmd = await file(path.join(npm, 'claude.cmd'), '');
    const claudeExe = await file(path.join(npm, 'claude.exe'), '');
    const localClaude = await file(path.join(local, 'claude.exe'), '');
    expect(await findExecutable('codex', win({ PATH: npm }))).toBe(codexCmd);
    expect(await findExecutable('claude', win({ PATH: npm }))).toBe(claudeExe);
    expect(await findExecutable('claude', win({ PATH: npm, PATHEXT: '.CMD;.EXE' }))).toBe(claudeCmd);
    expect(await findExecutable('claude', win({ PATH: `${local};${npm}` }))).toBe(localClaude);
    expect(await findExecutable('codex', win({ PATH: npm, PATHEXT: '.EXE' }))).toBeNull(); // no .cmd in PATHEXT
    expect(await findExecutable('codex', win({ PATH: npm, PATHEXT: '.PS1' }))).toBe(path.join(npm, 'codex.ps1'));
  });

  it('(OpenCode) npm: opencode.cmd beside its sh shim and .ps1 → the .cmd; Scoop / Chocolatey / zip: opencode.exe; an extensionless opencode alone is never a match', async () => {
    const base = await tmp();
    const npm = path.join(base, 'npm global ✨ (x86)');
    await file(path.join(npm, 'opencode'), '#!/bin/sh\n'); // npm's sh shim (Git Bash)
    await file(path.join(npm, 'opencode.ps1'), '');
    const cmd = await file(path.join(npm, 'opencode.cmd'), '@echo off\r\n');
    expect(await findExecutable('opencode', win({ PATH: npm }))).toBe(cmd);
    const scoop = path.join(base, 'scoop', 'shims');
    const exe = await file(path.join(scoop, 'opencode.exe'), '');
    expect(await findExecutable('opencode', win({ PATH: `${scoop};${npm}` }))).toBe(exe);
    const shimOnly = path.join(base, 'shim only');
    await file(path.join(shimOnly, 'opencode'), '#!/bin/sh\n');
    expect(await findExecutable('opencode', win({ PATH: shimOnly }))).toBeNull();
  });

  it('matches without regard to case and reports the real spelling; folders named like a match are skipped', async () => {
    const base = await tmp();
    const dir = path.join(base, 'Bin');
    await fsp.mkdir(path.join(dir, 'claude.exe'), { recursive: true }); // a folder
    const upper = await file(path.join(dir, 'CLAUDE.CMD'), '');
    expect(await findExecutable('Claude', win({ Path: dir, PathExt: '.exe;.cmd' }))).toBe(upper);
  });

  it('(review) a quoted PATH entry may contain ";" (cmd.exe and `where` accept it); an unbalanced quote runs to the end', async () => {
    const base = await tmp();
    const odd = path.join(base, 'tools; v2 ✨');
    const exe = await file(path.join(odd, 'claude.exe'), '');
    expect(pathEntries({ PATH: `"${odd}";C:\\x;;"C:\\y"` }, 'win32')).toEqual([odd, 'C:\\x', 'C:\\y']);
    expect(pathEntries({ PATH: `C:\\x;"C:\\a;b` }, 'win32')).toEqual(['C:\\x', 'C:\\a;b']);
    expect(pathEntries({ PATH: `C:\\p"a;b"q;C:\\z` }, 'win32')).toEqual(['C:\\pa;bq', 'C:\\z']);
    expect(await findExecutable('claude', win({ PATH: `C:\\nowhere;"${odd}"` }))).toBe(exe);
  });

  it('an empty PATH, missing folders and unreadable entries find nothing', async () => {
    expect(await findExecutable('claude', win({ PATH: '' }))).toBeNull();
    expect(await findExecutable('claude', win({ PATH: path.join(os.tmpdir(), 'hlg-no-such-dir-⌘') }))).toBeNull();
  });

  it.runIf(WIN)('(Windows) finds cmd.exe in System32 like `where cmd`', async () => {
    const found = await findExecutable('cmd');
    expect(found?.toLowerCase()).toBe(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe').toLowerCase());
    const where = execFileSync('where', ['cmd'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
    expect(found!.toLowerCase()).toBe(where.toLowerCase());
  });
});

// ---------------------------------------------------------------------------

describe('stripAnsi / parseAgentVersion', () => {
  it('removes colours, OSC titles and other escapes', () => {
    expect(stripAnsi('\u001b[1;32m2.1.285\u001b[0m \u001b]0;title\u0007(Claude Code)\u001b]2;x\u001b\\')).toBe('2.1.285 (Claude Code)');
  });

  it.each([
    ['2.1.285 (Claude Code)\n', '2.1.285'],
    ['2.1.76 (Claude Code)\r\n', '2.1.76'],
    ['1.0.0-beta.3 (Claude Code)', '1.0.0-beta.3'],
    ['\u001b[2m2.0.1\u001b[0m (Claude Code)', '2.0.1'],
    ['Warning: something 1.2.3.4 odd\n2.1.285 (Claude Code)', '2.1.285'],
    ['v3.0.0', '3.0.0'],
  ])('claude: %j → %s', (out, version) => {
    expect(parseAgentVersion('claude', out)).toEqual({ version });
  });

  it.each([
    ['Claude Code 3.0.0', '3.0.0'],
    ['claude-code v2.2.0\n', '2.2.0'],
  ])('(review) claude: the version next to the name: %j → %s', (out, version) => {
    expect(parseAgentVersion('claude', out)).toEqual({ version });
  });

  // (review) garbage that merely contains a version number must not be reported as Claude Code's version
  it.each([
    'Error: Claude Code requires Node.js 18 or newer; this is v16.20.2',
    'node:internal/modules/cjs/loader:1228\n  throw err;\nNode.js v22.20.0',
    'npm WARN using --force 10.9.3',
    'SyntaxError: Unexpected token (1.2.3)',
  ])('(review) claude: no version in garbage %j', (out) => {
    expect(parseAgentVersion('claude', out)).toEqual({});
  });

  it.each(['', '\n\n', 'error: unknown option --version', 'Claude Code', '1.2 (Claude Code)'])('claude: no version in %j', (out) => {
    expect(parseAgentVersion('claude', out)).toEqual({});
  });

  it.each([
    ['codex-cli 0.159.2\n', { version: '0.159.2', outdated: false }],
    ['codex-cli 0.1.2505172129', { version: '0.1.2505172129', outdated: false }], // the early Rust CLI reads AGENTS.md
    ['codex-cli 1.0.0-alpha.2\r\n', { version: '1.0.0-alpha.2', outdated: false }],
    ['WARNING: proceeding, even though we could not update PATH\ncodex-cli 0.200.0', { version: '0.200.0', outdated: false }],
    ['0.1.2504251709\n', { version: '0.1.2504251709', outdated: true }], // the obsolete TypeScript CLI
    ['0.1.2504161510', { version: '0.1.2504161510', outdated: true }],
    ['0.2.0', { version: '0.2.0', outdated: false }],
    ['\u001b[32mcodex-cli 0.159.2\u001b[0m', { version: '0.159.2', outdated: false }],
  ])('codex: %j → %j', (out, expected) => {
    expect(parseAgentVersion('codex', out)).toEqual(expected);
  });

  it.each(['', 'codex', 'error: unexpected argument', 'node: bad option'])('codex: no version in %j', (out) => {
    expect(parseAgentVersion('codex', out)).toEqual({});
  });

  it.each([
    ['1.18.34\n', { version: '1.18.34', outdated: false }],
    ['v1.18.34', { version: '1.18.34', outdated: false }],
    ['1.18.34\r\n', { version: '1.18.34', outdated: false }],
    ['\u001b[0m1.18.34\u001b[0m\n', { version: '1.18.34', outdated: false }],
    ['Warning: could not write the cache folder (EACCES)\n1.18.34', { version: '1.18.34', outdated: false }],
    ['2.0.0-beta.1', { version: '2.0.0-beta.1', outdated: false }],
    ['1.0.0', { version: '1.0.0', outdated: false }],
    ['0.0.55\n', { version: '0.0.55', outdated: true }], // the archived Go `opencode` (now Crush)
    ['0.9.1', { version: '0.9.1', outdated: true }], // a pre-1.0 OpenCode
    ['v0.15.31', { version: '0.15.31', outdated: true }],
    // (review) OpenCode's preview builds are `0.0.0-<channel>-<YYYYMMDDHHMM>` (packages/script/src/index.ts; the npm
    // dist-tags beta / next / dev, and any build from source, whose channel is its git branch): current, never 0.x
    ['0.0.0-beta-202608110357\n', { version: '0.0.0-beta-202608110357', outdated: false, preview: true }],
    ['0.0.0-next-202606270058', { version: '0.0.0-next-202606270058', outdated: false, preview: true }],
    ['0.0.0-dev-202610022056\r\n', { version: '0.0.0-dev-202610022056', outdated: false, preview: true }],
    ['v0.0.0-dev-202610022056', { version: '0.0.0-dev-202610022056', outdated: false, preview: true }],
    ['0.0.0-feat/mcp-timeouts-202610022056', { version: '0.0.0-feat/mcp-timeouts-202610022056', outdated: false, preview: true }],
    // …but nothing else of version 0: no timestamp, a shorter one, a Go pseudo-version (digits first), plain 0.0.0
    ['0.0.0', { version: '0.0.0', outdated: true }],
    ['0.0.0-beta.1', { version: '0.0.0-beta.1', outdated: true }],
    ['0.0.0-beta-2026081103', { version: '0.0.0-beta-2026081103', outdated: true }],
    ['v0.0.0-20250101123456-123456789012', { version: '0.0.0-20250101123456-123456789012', outdated: true }],
    ['0.1.0-beta-202608110357', { version: '0.1.0-beta-202608110357', outdated: true }],
  ])('(OpenCode) opencode: %j → %j', (out, expected) => {
    expect(parseAgentVersion('opencode', out)).toEqual(expected);
  });

  it.each([
    '',
    'opencode',
    "opencode-ai's postinstall script was not run",
    'Error: opencode 1.18.34 needs a newer glibc',
    'upgrading to 1.18.35 …',
    'opencode 1.18.34', // the real one prints the bare version only: a named version is not its shape
    '1.18',
    '1.18.34.5',
    'version: 1.18.34',
  ])('(OpenCode) opencode: no version in %j (never a number inside other text)', (out) => {
    expect(parseAgentVersion('opencode', out)).toEqual({});
  });

  it('never throws on random input; an OpenCode version is always a whole line of its own (seeded)', () => {
    const seed = 5150;
    const rng = makeRng(seed);
    const alphabet = 'codex-cli opencode 0123456789.()\n\r\u001b[m ClaudeCodev-+';
    for (let i = 0; i < 3000; i++) {
      const s = Array.from({ length: rng.int(41) }, () => alphabet[rng.int(alphabet.length)]).join('');
      for (const agent of AGENT_CLIS) {
        const r = parseAgentVersion(agent, s);
        if (r.version !== undefined) expect(r.version, `seed ${seed} ${agent} input ${JSON.stringify(s)}`).toMatch(/^\d+\.\d+\.\d+/);
        if (agent === 'opencode' && r.version !== undefined) {
          const lines = stripAnsi(s).split(/\r?\n|\r/).map((l) => l.trim());
          expect(lines.some((l) => l === r.version || l === `v${r.version}`), `seed ${seed}: ${JSON.stringify(s)} → ${r.version} from inside a line`).toBe(true);
          expect(r.outdated, `seed ${seed}: ${JSON.stringify(s)}`).toBe(r.version.startsWith('0.'));
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------

/** A fake CLI answering --version (POSIX sh script, or a .cmd on Windows). */
async function fakeCli(dir: string, name: string, lines: { posix: string; win: string }): Promise<string> {
  if (WIN) return file(path.join(dir, `${name}.cmd`), `@echo off\r\n${lines.win}\r\n`);
  return file(path.join(dir, name), `#!/bin/sh\n${lines.posix}\n`);
}

/** Node command line (for both shells) that writes its pid to `pidFile` and idles for 60 s. */
function idleNode(pidFile: string): { posix: string; win: string } {
  const js = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000)`;
  return {
    posix: `'${process.execPath}' -e "${js.replace(/"/g, '\\"')}"`,
    win: `"${process.execPath}" -e "${js.replace(/"/g, '\\"')}"`,
  };
}

describe('probeVersion (real processes)', () => {
  it('reads stdout and stderr of a CLI in a folder with spaces, unicode, % and & in its name', async () => {
    const dir = path.join(await tmp(), 'fake agents ✨ 100% & co');
    const cli = await fakeCli(dir, 'claude', { posix: 'echo "2.1.285 (Claude Code)"; echo warn >&2', win: 'echo 2.1.285 (Claude Code)\r\necho warn 1>&2' });
    const out = await probeVersion(cli);
    expect(out.timedOut).toBe(false);
    expect(out.code).toBe(0);
    expect(out.output).toContain('2.1.285 (Claude Code)');
    expect(out.output).toContain('warn');
  });

  it('runs a real executable (node as "claude") and reports its exit code', async () => {
    const dir = path.join(await tmp(), 'exe dir');
    await fsp.mkdir(dir);
    const exe = path.join(dir, WIN ? 'claude.exe' : 'claude');
    await fsp.copyFile(process.execPath, exe);
    if (!WIN) await fsp.chmod(exe, 0o755);
    const out = await probeVersion(exe, { timeoutMs: 20_000 });
    expect(out.output.trim()).toBe(process.version);
    expect(out.code).toBe(0);
    expect(parseAgentVersion('claude', out.output)).toEqual({ version: process.version.slice(1) });
  }, 30_000);

  it('a CLI that exits non-zero with its version on stderr still yields the version', async () => {
    const dir = await tmp();
    const cli = await fakeCli(dir, 'codex', { posix: 'echo "codex-cli 0.159.2" >&2; exit 3', win: 'echo codex-cli 0.159.2 1>&2\r\nexit /b 3' });
    const out = await probeVersion(cli);
    expect(out.code).toBe(3);
    expect(parseAgentVersion('codex', out.output)).toEqual({ version: '0.159.2', outdated: false });
  });

  it('a missing file answers with an error (and its errno code), never throws', async () => {
    const out = await probeVersion(path.join(os.tmpdir(), 'hlg-surely-missing-⌘', WIN ? 'claude.exe' : 'claude'));
    expect(out.code).toBeNull();
    expect(out.error ?? '').not.toBe('');
    expect(out.errno).toBe('ENOENT');
  });

  // *(OpenCode)* npm's opencode-ai installed without its install script (pnpm, --ignore-scripts) leaves a
  // placeholder text file where the native `opencode` executable belongs (measured on Linux, 1.18.34)
  const PLACEHOLDER = `echo "opencode-ai's postinstall script was not run" >&2\nexit 1\n`;

  it.skipIf(WIN)('(OpenCode, POSIX; Windows counterpart below) the broken install — a placeholder text file as `opencode` — is recognised from a real probe: its text (Linux runs it through /bin/sh) or ENOEXEC', async () => {
    const dir = path.join(await tmp(), 'npm global ✨');
    await file(path.join(dir, 'opencode'), PLACEHOLDER);
    const out = await probeVersion(path.join(dir, 'opencode'));
    expect(opencodeBrokenInstall(out, process.platform), JSON.stringify(out)).toBe(true);
    const info = await detectAgent('opencode', { env: { PATH: dir } });
    expect(info).toMatchObject({ id: 'opencode', found: true, outdated: true, hint: OPENCODE_REINSTALL_HINT });
    expect(info.version).toBeUndefined();
  });

  it.runIf(WIN)('(OpenCode, Windows) the broken install — a placeholder text file as `opencode.exe` — is recognised from a real probe, alone (Node: spawn UNKNOWN, measured) and behind npm\'s opencode.cmd shim (cmd.exe\'s message)', async () => {
    const dir = path.join(await tmp(), 'npm global ✨');
    await file(path.join(dir, 'opencode.exe'), PLACEHOLDER);
    const out = await probeVersion(path.join(dir, 'opencode.exe'));
    expect(opencodeBrokenInstall(out, 'win32'), JSON.stringify(out)).toBe(true);
    const info = await detectAgent('opencode', { env: { PATH: dir, PATHEXT: '.EXE' } });
    expect(info).toMatchObject({ id: 'opencode', found: true, outdated: true, hint: OPENCODE_REINSTALL_HINT });
    // npm's layout: <prefix>\opencode.cmd runs <prefix>\node_modules\opencode-ai\bin\opencode.exe (the placeholder)
    const npm = path.join(await tmp(), 'npm prefix ✨');
    await file(path.join(npm, 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'), PLACEHOLDER);
    await file(path.join(npm, 'opencode.cmd'), '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe"   %*\r\n');
    const viaCmd = await probeVersion(path.join(npm, 'opencode.cmd'));
    expect(opencodeBrokenInstall(viaCmd, 'win32'), JSON.stringify(viaCmd)).toBe(true);
    expect(await detectAgent('opencode', { env: { PATH: npm } })).toMatchObject({ found: true, outdated: true, hint: OPENCODE_REINSTALL_HINT });
  });

  it('caps a flood of output', async () => {
    const dir = await tmp();
    const js = `process.stdout.write('codex-cli 0.159.2\\n' + 'x'.repeat(2000000))`;
    const cli = await fakeCli(dir, 'codex', { posix: `'${process.execPath}' -e "${js}"`, win: `"${process.execPath}" -e "${js}"` });
    const out = await probeVersion(cli);
    expect(out.output.length).toBeLessThanOrEqual(64 * 1024);
    expect(parseAgentVersion('codex', out.output).version).toBe('0.159.2');
  });

  it.skipIf(WIN)('(review, POSIX; on Windows nothing is killed after an exit) after the CLI exited only its process group is signalled — never the reaped pid, which may already belong to another process', async () => {
    const dir = await tmp();
    const cli = await fakeCli(dir, 'claude', { posix: 'echo "2.1.285 (Claude Code)"', win: '' });
    const kill = vi.spyOn(process, 'kill');
    try {
      const out = await probeVersion(cli);
      expect(out.code).toBe(0);
      const signalled = kill.mock.calls.map(([pid]) => pid as number);
      expect(signalled.length).toBeGreaterThan(0); // the group of the exited CLI
      expect(signalled.filter((pid) => pid > 0), 'a plain pid was signalled after its exit').toEqual([]);
    } finally {
      kill.mockRestore();
    }
  });

  it('a hanging CLI times out quickly and its whole process tree dies (a grandchild holding the pipes too)', async () => {
    const dir = path.join(await tmp(), 'hang dir');
    const pidFile = path.join(dir, 'grandchild.pid');
    const cli = await fakeCli(dir, 'claude', idleNode(pidFile));
    const started = performance.now();
    const probe = probeVersion(cli, { timeoutMs: 3000 });
    // the grandchild started (so the timeout really has a tree to kill)
    expect(await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8') !== '', 10_000)).toBe(true);
    const out = await probe;
    const elapsed = performance.now() - started;
    expect(out.timedOut).toBe(true);
    expect(elapsed).toBeLessThan(8000);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    expect(await until(() => !alive(pid), 5000), `grandchild ${pid} still alive`).toBe(true);
  }, 20_000);
});

// ---------------------------------------------------------------------------

/** A stand-in CLI file the PATH lookup finds on this OS (`name`, or `name.exe` on Windows); never run. */
function bin(dir: string, name: string): Promise<string> {
  return file(path.join(dir, WIN ? `${name}.exe` : name), '');
}

function probeFor(outputs: Record<string, Partial<VersionOutput>>) {
  const calls: string[] = [];
  const probe = async (f: string): Promise<VersionOutput> => {
    calls.push(f);
    const o = outputs[path.basename(f).replace(/\.(exe|cmd)$/i, '')] ?? {};
    return { output: '', code: 0, timedOut: false, ...o };
  };
  return { probe, calls };
}

describe('detectAgent', () => {
  it('missing → found false with the install hint', async () => {
    expect(await detectAgent('claude', { env: { PATH: '' } })).toEqual({ id: 'claude', found: false, hint: CLAUDE_INSTALL_HINT });
    expect(await detectAgent('codex', { env: { PATH: '' } })).toEqual({ id: 'codex', found: false, hint: CODEX_INSTALL_HINT });
    expect(CLAUDE_INSTALL_HINT).toMatch(/https:\/\//);
    expect(CODEX_INSTALL_HINT).toContain('npm i -g @openai/codex@latest');
  });

  it('found: path + version; obsolete codex → outdated with the update hint', async () => {
    const dir = await tmp();
    await bin(dir, 'claude');
    await bin(dir, 'codex');
    const env = { PATH: dir };
    const { probe } = probeFor({ claude: { output: '2.1.285 (Claude Code)\n' }, codex: { output: '0.1.2504251709\n' } });
    expect(await detectAgent('claude', { env, probe })).toEqual({ id: 'claude', found: true, path: path.join(dir, WIN ? 'claude.exe' : 'claude'), version: '2.1.285' });
    const codex = await detectAgent('codex', { env, probe });
    expect(codex).toEqual({ id: 'codex', found: true, path: path.join(dir, WIN ? 'codex.exe' : 'codex'), version: '0.1.2504251709', outdated: true, hint: CODEX_OUTDATED_HINT });
    expect(CODEX_OUTDATED_HINT).toContain('npm i -g @openai/codex@latest');
  });

  it('found but no version (timeout, error, silence) → still found, with a hint and not outdated', async () => {
    const dir = await tmp();
    await bin(dir, 'codex');
    const env = { PATH: dir };
    for (const o of [{ timedOut: true, code: null }, { error: 'EACCES', code: null }, { output: 'usage: codex' }] as Partial<VersionOutput>[]) {
      const info = await detectAgent('codex', { env, probe: probeFor({ codex: o }).probe, timeoutMs: 5000 });
      expect(info.found).toBe(true);
      expect(info.outdated).toBeUndefined();
      expect(info.version).toBeUndefined();
      expect(info.hint).toMatch(/codex --version/);
    }
  });

  it('with real fake CLIs on the real platform (PATHEXT on Windows)', async () => {
    const dir = path.join(await tmp(), 'bin ✨');
    await fakeCli(dir, 'claude', { posix: 'echo "2.1.285 (Claude Code)"', win: 'echo 2.1.285 (Claude Code)' });
    await fakeCli(dir, 'codex', { posix: 'echo 0.1.2504251709', win: 'echo 0.1.2504251709' });
    const env = { ...process.env, PATH: dir, Path: dir };
    const claude = await detectAgent('claude', { env });
    expect(claude).toMatchObject({ found: true, version: '2.1.285' });
    expect(path.basename(claude.path!)).toBe(WIN ? 'claude.cmd' : 'claude');
    expect(await detectAgent('codex', { env })).toMatchObject({ found: true, outdated: true, version: '0.1.2504251709' });
  });
});

// ---------------------------------------------------------------------------
// *(OpenCode)* detection: versions, the broken install, the project's opencode.json, the model check (spec §11.6)
// ---------------------------------------------------------------------------

const PLACEHOLDER_TEXT = "opencode-ai's postinstall script was not run";

/** A folder with a never-run `opencode`, an empty home, and a project with (or without) an opencode.json. */
async function openCodeWorld(opts: { config?: boolean } = {}) {
  const dir = await tmp('hlg oc ✨ ');
  const home = path.join(dir, 'home');
  const project = path.join(dir, 'my project');
  await fsp.mkdir(home);
  await fsp.mkdir(project);
  if (opts.config !== false) await fsp.writeFile(path.join(project, 'opencode.json'), '{}\n');
  const exe = await bin(dir, 'opencode');
  const env: NodeJS.ProcessEnv = { PATH: dir, HOME: home, USERPROFILE: home };
  return { dir, home, project, exe, env, withModel: { ...env, OPENCODE_AUTH_CONTENT: '{"anthropic":{"type":"api","key":"x"}}' } as NodeJS.ProcessEnv };
}

const ocProbe = (o: Partial<VersionOutput>) => probeFor({ opencode: o }).probe;

describe('(OpenCode) detectAgent — versions and the broken install', () => {
  it('missing → the install hint only (npm must run its install script), whatever the project or the model', async () => {
    const w = await openCodeWorld({ config: false });
    for (const loginHints of [false, true]) {
      expect(await detectAgent('opencode', { env: { ...w.env, PATH: '' }, projectRoot: w.project, loginHints })).toEqual({ id: 'opencode', found: false, hint: OPENCODE_INSTALL_HINT });
    }
    expect(OPENCODE_INSTALL_HINT).toContain('npm i -g opencode-ai@latest');
    expect(OPENCODE_INSTALL_HINT).toContain('https://opencode.ai/docs/');
    expect(OPENCODE_INSTALL_HINT).toMatch(/not pnpm, not --ignore-scripts/);
    expect(OPENCODE_INSTALL_HINT).toMatch(/Restart halugraph from a new terminal/);
  });

  it.each(['0.0.55', '0.9.1', 'v0.15.31'])('%s (the archived Go opencode, a pre-1.0 OpenCode) → outdated with its hint only: no model or config hint, no firstPrompt', async (out) => {
    const w = await openCodeWorld({ config: false });
    for (const loginHints of [false, true]) {
      const info = await detectAgent('opencode', { env: w.env, probe: ocProbe({ output: `${out}\n` }), projectRoot: w.project, loginHints });
      expect(info).toEqual({ id: 'opencode', found: true, path: w.exe, version: out.replace(/^v/, ''), outdated: true, hint: OPENCODE_OUTDATED_HINT });
    }
    expect(OPENCODE_OUTDATED_HINT).toContain('npm i -g opencode-ai@latest');
    expect(OPENCODE_OUTDATED_HINT).toMatch(/archived Go program/);
  });

  it('OPENCODE_BROKEN_PATTERNS: the placeholder text, ENOEXEC, and on Windows the texts, error 193, UNKNOWN (measured) and EFTYPE', () => {
    expect(OPENCODE_BROKEN_PATTERNS.text.test(PLACEHOLDER_TEXT)).toBe(true);
    expect(OPENCODE_BROKEN_PATTERNS.errno).toContain('ENOEXEC');
    expect(OPENCODE_BROKEN_PATTERNS.windowsText.test('%1 is not a valid Win32 application.')).toBe(true);
    expect(OPENCODE_BROKEN_PATTERNS.windowsText.test('The system cannot execute the specified program.')).toBe(true);
    expect(OPENCODE_BROKEN_PATTERNS.windowsText.test("This version of C:\\x\\opencode.exe is not compatible with the version of Windows you're running.")).toBe(true);
    expect(OPENCODE_BROKEN_PATTERNS.windowsCode).toBe(193);
    expect(OPENCODE_BROKEN_PATTERNS.windowsErrno).toEqual(['UNKNOWN', 'EFTYPE']);
  });

  const broken: [string, NodeJS.Platform, Partial<VersionOutput>][] = [
    ['the placeholder text, exit 1 (linux)', 'linux', { output: `${PLACEHOLDER_TEXT}\n`, code: 1 }],
    ['the placeholder text (darwin)', 'darwin', { output: PLACEHOLDER_TEXT, code: 1 }],
    ['the placeholder text (win32)', 'win32', { output: PLACEHOLDER_TEXT, code: 1 }],
    ['spawn ENOEXEC (darwin)', 'darwin', { output: '', code: null, error: 'spawn /usr/local/bin/opencode ENOEXEC', errno: 'ENOEXEC' }],
    ['spawn ENOEXEC (linux)', 'linux', { output: '', code: null, error: 'spawn ENOEXEC', errno: 'ENOEXEC' }],
    ['"not a valid Win32 application" (win32, cmd.exe)', 'win32', { output: "'C:\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe' is not a valid Win32 application.\r\n", code: 1 }],
    ['"cannot execute the specified program" (win32)', 'win32', { output: 'The system cannot execute the specified program.\r\n', code: 1 }],
    ['cmd.exe through npm\'s opencode.cmd (win32, measured)', 'win32', { output: "This version of C:\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe is not compatible with the version of Windows you're running. Check your computer's system information and then contact the software publisher.\r\n", code: 1 }],
    ['exit 193 (win32)', 'win32', { output: '', code: 193 }],
    ['spawn EFTYPE = error 193 (win32)', 'win32', { output: '', code: null, error: 'spawn EFTYPE', errno: 'EFTYPE' }],
    ['spawn UNKNOWN (win32: Node spawning the placeholder .exe, measured)', 'win32', { output: '', code: null, error: 'spawn UNKNOWN', errno: 'UNKNOWN' }],
  ];
  it.each(broken)('the broken install — %s → outdated with the reinstall hint, no version', async (_label, platform, out) => {
    const w = await openCodeWorld({ config: false });
    // POSIX lookup rules need POSIX paths: on a Windows host the (platform-independent) POSIX forms are detected with
    // the host's rules; the simulated platform's own rule is checked by opencodeBrokenInstall below
    const lookup = WIN && platform !== 'win32' ? undefined : platform;
    await file(path.join(w.dir, (lookup ?? process.platform) === 'win32' ? 'opencode.cmd' : 'opencode'), '');
    const info = await detectAgent('opencode', { env: w.env, platform: lookup, probe: ocProbe(out), projectRoot: w.project });
    expect(info).toMatchObject({ id: 'opencode', found: true, outdated: true, hint: OPENCODE_REINSTALL_HINT });
    expect(info.version).toBeUndefined();
    expect(info.firstPrompt).toBeUndefined();
    expect(opencodeBrokenInstall({ output: '', code: 0, timedOut: false, ...out }, platform)).toBe(true);
  });

  it('(review) an OpenCode that printed its version runs: never the broken install, whatever else the probe shows', async () => {
    const w = await openCodeWorld();
    await file(path.join(w.dir, 'opencode.cmd'), '');
    for (const [platform, out] of [
      ['win32', { output: '1.18.34\r\n', code: 193 }],
      ['linux', { output: `${PLACEHOLDER_TEXT} (an old warning)\n1.18.34\n`, code: 0 }],
    ] as [NodeJS.Platform, Partial<VersionOutput>][]) {
      // (POSIX lookup rules need POSIX paths: on a Windows host the host's rules)
      const lookup = WIN && platform !== 'win32' ? undefined : platform;
      if (lookup !== undefined && lookup !== 'win32') await file(path.join(w.dir, 'opencode'), '');
      const info = await detectAgent('opencode', { env: w.withModel, platform: lookup, probe: ocProbe(out), projectRoot: w.project });
      expect(info, platform).toMatchObject({ found: true, version: '1.18.34' });
      expect(info.outdated, platform).toBeUndefined();
      expect(info.hint, platform).toBeUndefined();
    }
  });

  it('the Windows forms count only on win32; a version printed means it runs (never broken)', () => {
    const none = { output: '', code: 0, timedOut: false };
    expect(opencodeBrokenInstall({ ...none, output: 'The system cannot execute the specified program.' }, 'linux')).toBe(false);
    expect(opencodeBrokenInstall({ ...none, code: 193 }, 'linux')).toBe(false);
    expect(opencodeBrokenInstall({ ...none, errno: 'EFTYPE' }, 'darwin')).toBe(false);
    expect(opencodeBrokenInstall({ ...none, code: null, errno: 'UNKNOWN', error: 'spawn UNKNOWN' }, 'linux')).toBe(false);
    expect(opencodeBrokenInstall({ ...none, output: 'usage: opencode' }, 'win32')).toBe(false);
    expect(opencodeBrokenInstall({ ...none, timedOut: true, code: null }, 'win32')).toBe(false);
    expect(OPENCODE_REINSTALL_HINT).toContain('npm i -g opencode-ai@latest');
    expect(OPENCODE_REINSTALL_HINT).toMatch(/pnpm or --ignore-scripts/);
  });

  it(`a version below the oldest checked one (${OPENCODE_TESTED_VERSION}) is current with the "older" hint; the checked one and newer ones get no version hint`, async () => {
    const w = await openCodeWorld();
    const older = await detectAgent('opencode', { env: w.withModel, probe: ocProbe({ output: '1.0.0\n' }), projectRoot: w.project });
    expect(older).toEqual({ id: 'opencode', found: true, path: w.exe, version: '1.0.0', hint: opencodeOlderHint('1.0.0') });
    expect(opencodeOlderHint('1.0.0')).toBe(
      `OpenCode 1.0.0 is older than the versions halugraph was checked with (from ${OPENCODE_TESTED_VERSION}). OpenCode ignores settings it does not know, so if halugraph's tools are missing or it asks before every command, update it (\`opencode upgrade\` or \`npm i -g opencode-ai@latest\`).`,
    );
    for (const v of [OPENCODE_TESTED_VERSION, '1.18.35', '2.0.0', '2.0.0-beta.1']) {
      expect(await detectAgent('opencode', { env: w.withModel, probe: ocProbe({ output: v }), projectRoot: w.project }), v).toEqual({ id: 'opencode', found: true, path: w.exe, version: v });
    }
    // a pre-release of the checked version is older than it
    expect((await detectAgent('opencode', { env: w.withModel, probe: ocProbe({ output: `${OPENCODE_TESTED_VERSION}-beta.1` }), projectRoot: w.project })).hint).toBe(opencodeOlderHint(`${OPENCODE_TESTED_VERSION}-beta.1`));
  });

  it.each(['0.0.0-beta-202608110357', '0.0.0-next-202606270058', '0.0.0-dev-202610022056'])('(review) a preview build (%s: npm i -g opencode-ai@beta / next / dev) is current — it starts, with the preview hint (never "outdated", never "older")', async (v) => {
    const w = await openCodeWorld();
    const info = await detectAgent('opencode', { env: w.withModel, probe: ocProbe({ output: `${v}\n` }), projectRoot: w.project });
    expect(info).toEqual({ id: 'opencode', found: true, path: w.exe, version: v, hint: opencodePreviewHint(v) });
    expect(opencodePreviewHint(v)).toBe(
      `OpenCode ${v} is a preview build (beta, next or dev), and halugraph was checked with releases (from ${OPENCODE_TESTED_VERSION}). OpenCode ignores settings it does not know, so if halugraph's tools are missing or it asks before every command, install the release: \`npm i -g opencode-ai@latest\`.`,
    );
    // the model and config checks run as for any current OpenCode
    const bare = await openCodeWorld({ config: false });
    const noModel = await detectAgent('opencode', { env: bare.env, probe: ocProbe({ output: v }), projectRoot: bare.project, loginHints: true });
    // *(halugraph AI)* the sign-in hint is `modelHint`; the card shows both, in this order
    expect(noModel).toMatchObject({ found: true, version: v, firstPrompt: false, hint: [OPENCODE_NO_CONFIG_HINT, opencodePreviewHint(v)].join(' '), modelHint: OPENCODE_SIGN_IN_HINT });
    expect(shownHint(noModel)).toBe([OPENCODE_NO_CONFIG_HINT, opencodePreviewHint(v), OPENCODE_SIGN_IN_HINT].join(' '));
    expect(noModel.outdated).toBeUndefined();
  });

  it('--version timing out, failing or printing no version → current, with the "may still work" hint (and the model / config checks still run)', async () => {
    const w = await openCodeWorld();
    for (const o of [{ timedOut: true, code: null }, { error: 'spawn EACCES', errno: 'EACCES', code: null }, { output: 'usage: opencode [project]' }] as Partial<VersionOutput>[]) {
      const info = await detectAgent('opencode', { env: w.withModel, probe: ocProbe(o), projectRoot: w.project, timeoutMs: 5000 });
      expect(info).toMatchObject({ found: true });
      expect(info.outdated).toBeUndefined();
      expect(info.hint).toMatch(/^`opencode --version` .*It may still work — try it in a terminal\.$/);
      const noModel = await detectAgent('opencode', { env: w.env, probe: ocProbe(o), projectRoot: w.project, timeoutMs: 5000 });
      expect(noModel.firstPrompt).toBe(false);
      expect(noModel.hint).toBe(info.hint);
      expect(noModel.modelHint).toBe(OPENCODE_NO_MODEL_HINT);
      expect(shownHint(noModel)).toBe(`${info.hint} ${OPENCODE_NO_MODEL_HINT}`);
    }
  });
});

describe('(OpenCode) detectAgent — the project config, the model, firstPrompt and the hint order', () => {
  const current = ocProbe({ output: '1.18.34\n' });

  it('no model set up → firstPrompt false and the no-model hint (local) / the sign-in hint (hosted), as `modelHint`; a model → neither', async () => {
    const w = await openCodeWorld();
    // *(halugraph AI)* the model / sign-in hint is `modelHint`, apart from `hint` (none here)
    expect(await detectAgent('opencode', { env: w.env, probe: current, projectRoot: w.project })).toEqual({ id: 'opencode', found: true, path: w.exe, version: '1.18.34', firstPrompt: false, modelHint: OPENCODE_NO_MODEL_HINT });
    expect(await detectAgent('opencode', { env: w.env, probe: current, projectRoot: w.project, loginHints: true })).toEqual({ id: 'opencode', found: true, path: w.exe, version: '1.18.34', firstPrompt: false, modelHint: OPENCODE_SIGN_IN_HINT });
    for (const loginHints of [false, true]) {
      const info = await detectAgent('opencode', { env: w.withModel, probe: current, projectRoot: w.project, loginHints });
      expect(info).toEqual({ id: 'opencode', found: true, path: w.exe, version: '1.18.34' });
      expect('firstPrompt' in info).toBe(false);
    }
    expect(OPENCODE_NO_MODEL_HINT).toMatch(/\/connect/);
    expect(OPENCODE_NO_MODEL_HINT).toContain('Read AGENTS.md and strictly follow it.');
    expect(OPENCODE_SIGN_IN_HINT).toContain('opencode auth login');
    expect(OPENCODE_SIGN_IN_HINT).toMatch(/device-code login in ChatGPT's settings/);
  });

  it('a model set up in a real auth.json of the home folder (and gone again) is seen at the next detection', async () => {
    const w = await openCodeWorld();
    const dataDir = path.join(w.home, '.local', 'share', 'opencode');
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.writeFile(path.join(dataDir, 'auth.json'), '{"github-copilot":{"type":"oauth"}}');
    expect((await detectAgent('opencode', { env: w.env, probe: current, projectRoot: w.project })).firstPrompt).toBeUndefined();
    await fsp.writeFile(path.join(dataDir, 'auth.json'), '{}'); // `opencode auth logout` of the last provider
    expect((await detectAgent('opencode', { env: w.env, probe: current, projectRoot: w.project })).firstPrompt).toBe(false);
  });

  it('the project has no opencode.json / opencode.jsonc (or a FOLDER of that name) → the no-config hint, local and hosted; a regular file of either name → none', async () => {
    const w = await openCodeWorld({ config: false });
    for (const loginHints of [false, true]) {
      expect(await detectAgent('opencode', { env: w.withModel, probe: current, projectRoot: w.project, loginHints })).toEqual({ id: 'opencode', found: true, path: w.exe, version: '1.18.34', hint: OPENCODE_NO_CONFIG_HINT });
    }
    await fsp.mkdir(path.join(w.project, 'opencode.json'));
    expect((await detectAgent('opencode', { env: w.withModel, probe: current, projectRoot: w.project })).hint).toBe(OPENCODE_NO_CONFIG_HINT);
    await fsp.writeFile(path.join(w.project, 'opencode.jsonc'), '// mine\n{}\n');
    expect((await detectAgent('opencode', { env: w.withModel, probe: current, projectRoot: w.project })).hint).toBeUndefined();
    await fsp.rm(path.join(w.project, 'opencode.jsonc'));
    await fsp.rmdir(path.join(w.project, 'opencode.json'));
    await fsp.writeFile(path.join(w.project, 'opencode.json'), ''); // the content is not checked
    expect((await detectAgent('opencode', { env: w.withModel, probe: current, projectRoot: w.project })).hint).toBeUndefined();
    // without a project root (a launcher that does not know it) there is no check
    await fsp.rm(path.join(w.project, 'opencode.json'));
    expect((await detectAgent('opencode', { env: w.withModel, probe: current })).hint).toBeUndefined();
    expect(OPENCODE_NO_CONFIG_HINT).toContain('halugraph init .');
  });

  it('the hint order: no-config → older (or the version could not be read) in `hint`, then no-model / sign-in in `modelHint`; shown together they read as before', async () => {
    const w = await openCodeWorld({ config: false });
    const older = ocProbe({ output: '1.2.3' });
    const local = await detectAgent('opencode', { env: w.env, probe: older, projectRoot: w.project });
    expect(local).toMatchObject({ hint: [OPENCODE_NO_CONFIG_HINT, opencodeOlderHint('1.2.3')].join(' '), modelHint: OPENCODE_NO_MODEL_HINT });
    expect(shownHint(local)).toBe([OPENCODE_NO_CONFIG_HINT, opencodeOlderHint('1.2.3'), OPENCODE_NO_MODEL_HINT].join(' '));
    const hosted = await detectAgent('opencode', { env: w.env, probe: older, projectRoot: w.project, loginHints: true });
    expect(hosted).toMatchObject({ hint: [OPENCODE_NO_CONFIG_HINT, opencodeOlderHint('1.2.3')].join(' '), modelHint: OPENCODE_SIGN_IN_HINT });
    expect(hosted.hint).not.toContain(OPENCODE_SIGN_IN_HINT);
    expect(shownHint(hosted)).toBe([OPENCODE_NO_CONFIG_HINT, opencodeOlderHint('1.2.3'), OPENCODE_SIGN_IN_HINT].join(' '));
    const silent = await detectAgent('opencode', { env: w.env, probe: ocProbe({ output: '' }), projectRoot: w.project });
    expect(silent.hint).toBe([OPENCODE_NO_CONFIG_HINT, '`opencode --version` printed no version. It may still work — try it in a terminal.'].join(' '));
    expect(silent.modelHint).toBe(OPENCODE_NO_MODEL_HINT);
    // a model set up: no modelHint at all
    expect('modelHint' in (await detectAgent('opencode', { env: w.withModel, probe: older, projectRoot: w.project, loginHints: true }))).toBe(false);
  });

  it('Claude Code and Codex never get firstPrompt, the no-config or a model hint', async () => {
    const w = await openCodeWorld({ config: false });
    await bin(w.dir, 'claude');
    await bin(w.dir, 'codex');
    const { probe } = probeFor({ claude: { output: '2.1.285 (Claude Code)' }, codex: { output: 'codex-cli 0.159.2' } });
    expect(await detectAgent('claude', { env: w.env, probe, projectRoot: w.project, loginHints: true })).toEqual({ id: 'claude', found: true, path: path.join(w.dir, WIN ? 'claude.exe' : 'claude'), version: '2.1.285' });
    const codex = await detectAgent('codex', { env: w.env, probe, projectRoot: w.project });
    expect(codex).toEqual({ id: 'codex', found: true, path: path.join(w.dir, WIN ? 'codex.exe' : 'codex'), version: '0.159.2' });
  });
});

describe('(OpenCode) opencodeAuthFile / opencodeModelSetUp (pure; files injected)', () => {
  const P = path.posix;
  const W = path.win32;
  const files = (m: Record<string, string>) => (f: string) => (Object.hasOwn(m, f) ? m[f] : null);
  const HOME = '/home/ada lovelace';
  const AUTH = P.join(HOME, '.local', 'share', 'opencode', 'auth.json');

  it('opencodeAuthFile: $XDG_DATA_HOME/opencode/auth.json (absolute only), else ~/.local/share/opencode/auth.json; Windows: USERPROFILE, then HOME; null without a home', () => {
    expect(opencodeAuthFile({ HOME }, 'linux')).toBe(AUTH);
    expect(opencodeAuthFile({ HOME, XDG_DATA_HOME: '/data ✨' }, 'linux')).toBe(P.join('/data ✨', 'opencode', 'auth.json'));
    expect(opencodeAuthFile({ HOME, XDG_DATA_HOME: 'relative/data' }, 'linux')).toBe(AUTH);
    expect(opencodeAuthFile({ HOME, XDG_DATA_HOME: '' }, 'darwin')).toBe(AUTH);
    expect(opencodeAuthFile({ USERPROFILE: 'C:\\Users\\Ada Lovelace', HOME: 'C:\\other' }, 'win32')).toBe(W.join('C:\\Users\\Ada Lovelace', '.local', 'share', 'opencode', 'auth.json'));
    expect(opencodeAuthFile({ HOME: 'C:\\Users\\a' }, 'win32')).toBe(W.join('C:\\Users\\a', '.local', 'share', 'opencode', 'auth.json'));
    expect(opencodeAuthFile({ userprofile: 'C:\\Users\\b', XDG_DATA_HOME: 'D:\\xdg' }, 'win32')).toBe(W.join('D:\\xdg', 'opencode', 'auth.json'));
    expect(opencodeAuthFile({ USERPROFILE: 'C:\\Users\\b', XDG_DATA_HOME: 'xdg' }, 'win32')).toBe(W.join('C:\\Users\\b', '.local', 'share', 'opencode', 'auth.json'));
    expect(opencodeAuthFile({}, 'linux')).toBeNull();
    expect(opencodeAuthFile({ HOME: '' }, 'linux')).toBeNull();
    expect(opencodeAuthFile({ HOME: 'relative' }, 'linux')).toBeNull();
  });

  it('nothing set up → false; disabled_providers alone (the test guard) is not a model', () => {
    expect(opencodeModelSetUp({ HOME }, files({}), 'linux', '/p')).toBe(false);
    expect(opencodeModelSetUp({}, files({}), 'linux')).toBe(false);
    expect(opencodeModelSetUp({ HOME, OPENCODE_CONFIG_CONTENT: '{"disabled_providers":["opencode"]}', OPENCODE_DISABLE_AUTOUPDATE: '1' }, files({}), 'linux', '/p')).toBe(false);
    expect(opencodeModelSetUp({ HOME, OPENCODE_CONFIG_CONTENT: '{"enabled_providers":["x"],"small_model":"x/y"}' }, files({}), 'linux')).toBe(false);
  });

  it.each<[string, NodeJS.ProcessEnv, Record<string, string>, NodeJS.Platform?, string?]>([
    ['OPENCODE_AUTH_CONTENT', { HOME, OPENCODE_AUTH_CONTENT: '{"openai":{"type":"oauth"}}' }, {}],
    ['auth.json in ~/.local/share/opencode', { HOME }, { [AUTH]: '{"anthropic":{"type":"api","key":"k"}}' }],
    ['auth.json under an absolute XDG_DATA_HOME', { HOME, XDG_DATA_HOME: '/xdg data' }, { '/xdg data/opencode/auth.json': '{"x":{}}' }],
    ['auth.json under USERPROFILE (Windows)', { USERPROFILE: 'C:\\Users\\Ada Lovelace' }, { 'C:\\Users\\Ada Lovelace\\.local\\share\\opencode\\auth.json': '{"x":{}}' }, 'win32'],
    ['"model" in OPENCODE_CONFIG_CONTENT', { HOME, OPENCODE_CONFIG_CONTENT: '{"model": "anthropic/claude-sonnet-4-5"}' }, {}],
    ['"provider" in OPENCODE_CONFIG_CONTENT', { HOME, OPENCODE_CONFIG_CONTENT: '{"provider" :{"ollama":{}}}' }, {}],
    ['"model" in the OPENCODE_CONFIG file', { HOME, OPENCODE_CONFIG: '/etc/oc.json' }, { '/etc/oc.json': '{\n  "model": "x/y"\n}' }],
    ['"model" in ~/.config/opencode/config.json', { HOME }, { [P.join(HOME, '.config', 'opencode', 'config.json')]: '{"model":"x/y"}' }],
    ['"provider" in ~/.config/opencode/opencode.json', { HOME }, { [P.join(HOME, '.config', 'opencode', 'opencode.json')]: '{"provider":{}}' }],
    ['"model" in ~/.config/opencode/opencode.jsonc', { HOME }, { [P.join(HOME, '.config', 'opencode', 'opencode.jsonc')]: '// mine\n{"model":"x/y"}' }],
    ['"model" under an absolute XDG_CONFIG_HOME', { HOME, XDG_CONFIG_HOME: '/cfg' }, { '/cfg/opencode/opencode.json': '{"model":"x/y"}' }],
    ['"model" in the global config under USERPROFILE (Windows)', { USERPROFILE: 'C:\\Users\\a' }, { 'C:\\Users\\a\\.config\\opencode\\opencode.json': '{"model":"x/y"}' }, 'win32'],
    ['"model" in the project\'s opencode.json', { HOME }, { '/p ✨/opencode.json': '{"model":"x/y"}' }, 'linux', '/p ✨'],
    ['"provider" in the project\'s opencode.jsonc', { HOME }, { '/p ✨/opencode.jsonc': '{"provider":{"x":{}}}' }, 'linux', '/p ✨'],
    ['ANTHROPIC_API_KEY', { HOME, ANTHROPIC_API_KEY: 'sk-x' }, {}],
    ['OPENROUTER_API_KEY', { HOME, OPENROUTER_API_KEY: 'x' }, {}],
    ['a lower-case openai_api_key on Windows (one variable there)', { USERPROFILE: 'C:\\Users\\a', openai_api_key: 'x' }, {}, 'win32'],
  ])('each signal alone → true: %s', (_label, env, m, platform = 'linux', root = undefined) => {
    expect(opencodeModelSetUp(env, files(m), platform, root)).toBe(true);
  });

  it.each(OPENCODE_PROVIDER_KEY_VARS)('(review) the provider key %s alone → true (a provider of OpenCode\'s catalogue: OpenCode loads it before OpenCode Zen)', (name) => {
    expect(opencodeModelSetUp({ HOME, [name]: 'k' }, files({}), 'linux')).toBe(true);
    expect(opencodeModelSetUp({ USERPROFILE: 'C:\\Users\\a', [name.toLowerCase()]: 'k' }, files({}), 'win32')).toBe(true);
    expect(opencodeModelSetUp({ HOME, [name]: ' ' }, files({}), 'linux')).toBe(false);
  });

  it('(review) only the named provider keys count: other *_API_KEY variables of AI tools are no OpenCode provider (the prompt would go to OpenCode Zen)', () => {
    const others = ['TAVILY_API_KEY', 'LANGSMITH_API_KEY', 'PINECONE_API_KEY', 'LANGCHAIN_API_KEY', 'EXA_API_KEY', 'SENDGRID_API_KEY', 'MY_API_KEY'];
    for (const name of others) {
      expect(opencodeModelSetUp({ HOME, [name]: 'k' }, files({}), 'linux'), name).toBe(false);
      expect(opencodeModelSetUp({ USERPROFILE: 'C:\\Users\\a', [name]: 'k' }, files({}), 'win32'), `${name} (win32)`).toBe(false);
      expect(OPENCODE_PROVIDER_KEY_VARS, name).not.toContain(name);
    }
    expect(opencodeModelSetUp({ HOME, ...Object.fromEntries(others.map((n) => [n, 'k'])) }, files({}), 'linux')).toBe(false);
    // the list: the major providers, each a single-variable provider of the catalogue OpenCode 1.18.34 loads (models.dev)
    expect(OPENCODE_PROVIDER_KEY_VARS).toEqual(expect.arrayContaining(['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'GROQ_API_KEY', 'XAI_API_KEY', 'DEEPSEEK_API_KEY', 'MISTRAL_API_KEY']));
    for (const name of OPENCODE_PROVIDER_KEY_VARS) expect(name).toMatch(/^[A-Z][A-Z0-9_]*_API_KEY$/);
    // OpenCode Zen's own key stays out (Zen is what the check keeps the first prompt from by accident): its owner
    // types the prompt once
    expect(OPENCODE_PROVIDER_KEY_VARS).not.toContain('OPENCODE_API_KEY');
  });

  it.each<[string, NodeJS.ProcessEnv, Record<string, string>, NodeJS.Platform?, string?]>([
    ['an empty OPENCODE_AUTH_CONTENT', { HOME, OPENCODE_AUTH_CONTENT: '  ' }, {}],
    ['an empty auth.json', { HOME }, { [AUTH]: '' }],
    ['a blank auth.json', { HOME }, { [AUTH]: ' \n' }],
    ['an auth.json without an entry (after the last logout)', { HOME }, { [AUTH]: '{ }\n' }],
    ['auth.json under a RELATIVE XDG_DATA_HOME', { HOME, XDG_DATA_HOME: 'rel' }, { 'rel/opencode/auth.json': '{"x":{}}' }],
    ['a global config under a RELATIVE XDG_CONFIG_HOME', { HOME, XDG_CONFIG_HOME: 'cfg' }, { 'cfg/opencode/opencode.json': '{"model":"x"}' }],
    ['an empty *_API_KEY', { HOME, ANTHROPIC_API_KEY: '' }, {}],
    ['a *_API_KEY of blanks', { HOME, ANTHROPIC_API_KEY: '   ' }, {}],
    ['a name that only contains _API_KEY', { HOME, MY_API_KEYS: 'x', API_KEY_FILE: 'x' }, {}],
    ['a lower-case *_api_key on POSIX (another variable there)', { HOME, anthropic_api_key: 'x' }, {}],
    ['"model" only as part of another key', { HOME, OPENCODE_CONFIG_CONTENT: '{"small_model":"x/y","disabled_providers":["opencode"]}' }, {}],
    ['a missing OPENCODE_CONFIG file', { HOME, OPENCODE_CONFIG: '/nowhere.json' }, {}],
    ['the project config without a root given', { HOME }, { '/p/opencode.json': '{"model":"x"}' }, 'linux', undefined],
    ['the project config of another root', { HOME }, { '/p/opencode.json': '{"model":"x"}' }, 'linux', '/q'],
  ])('→ false: %s', (_label, env, m, platform = 'linux', root = undefined) => {
    expect(opencodeModelSetUp(env, files(m), platform, root)).toBe(false);
  });

  it('a file reader that throws counts as "no file" — never a throw', () => {
    const boom = () => {
      throw new Error('EACCES');
    };
    expect(opencodeModelSetUp({ HOME, OPENCODE_CONFIG: '/x.json' }, boom, 'linux', '/p')).toBe(false);
    expect(opencodeModelSetUp({ HOME, ANTHROPIC_API_KEY: 'k' }, boom, 'linux', '/p')).toBe(true);
  });

  it('readTextFile (the real reader): a regular file\'s text; null for a missing file, a folder of that name or an unreadable file', async () => {
    const dir = await tmp('hlg oc read ✨ ');
    await fsp.writeFile(path.join(dir, 'auth.json'), '{"x":{}}');
    expect(readTextFile(path.join(dir, 'auth.json'))).toBe('{"x":{}}');
    expect(readTextFile(path.join(dir, 'missing.json'))).toBeNull();
    await fsp.mkdir(path.join(dir, 'folder.json'));
    expect(readTextFile(path.join(dir, 'folder.json'))).toBeNull();
    // a huge file is read only up to its first MiB
    await fsp.writeFile(path.join(dir, 'big.json'), `{"model":"x"}${' '.repeat(3 * 1024 * 1024)}`);
    expect(readTextFile(path.join(dir, 'big.json'))!.length).toBe(1024 * 1024);
    if (!WIN && process.getuid?.() !== 0) {
      await fsp.writeFile(path.join(dir, 'locked.json'), '{"model":"x"}', { mode: 0o000 });
      await fsp.chmod(path.join(dir, 'locked.json'), 0o000);
      expect(readTextFile(path.join(dir, 'locked.json'))).toBeNull();
    }
  });

  it('with the real files: a folder named auth.json is no model', async () => {
    const w = await openCodeWorld();
    await fsp.mkdir(path.join(w.home, '.local', 'share', 'opencode', 'auth.json'), { recursive: true });
    expect(opencodeModelSetUp(w.env, readTextFile, process.platform, w.project)).toBe(false);
    expect((await detectAgent('opencode', { env: w.env, probe: ocProbe({ output: '1.18.34' }), projectRoot: w.project })).firstPrompt).toBe(false);
  });
});

describe('HALUGRAPH_AGENT_PATH (detection-only PATH, for tests)', () => {
  it('replaces PATH for detection only, so a real CLI further down PATH can count as missing', async () => {
    const real = await tmp();
    const only = await tmp();
    await bin(real, 'claude');
    await bin(real, 'codex');
    await bin(only, 'codex');
    const { probe } = probeFor({ codex: { output: 'codex-cli 0.159.2' } });
    const env = { PATH: `${only}${path.delimiter}${real}`, HALUGRAPH_AGENT_PATH: only };
    expect(await detectAgent('claude', { env, probe })).toMatchObject({ found: false });
    expect(await detectAgent('codex', { env, probe })).toMatchObject({ found: true, path: path.join(only, WIN ? 'codex.exe' : 'codex') });
    expect(await detectAgent('claude', { env: { ...env, HALUGRAPH_AGENT_PATH: '' }, probe })).toMatchObject({ found: false });
    const { HALUGRAPH_AGENT_PATH: _unused, ...plain } = env;
    expect(await detectAgent('claude', { env: plain, probe })).toMatchObject({ found: true });
  });
});

describe('AgentDetector', () => {
  async function setup() {
    const dir = await tmp();
    await bin(dir, 'claude');
    const { probe, calls } = probeFor({ claude: { output: '2.1.0 (Claude Code)' } });
    let clock = 0;
    const detector = new AgentDetector({ env: { PATH: dir }, probe, now: () => clock, ttlMs: 10_000 });
    return { dir, detector, calls, tick: (ms: number) => (clock += ms) };
  }

  it('lists claude, codex, opencode (AGENT_CLIS order) and caches for the TTL', async () => {
    const { detector, calls, tick } = await setup();
    const first = await detector.available();
    expect(AGENT_CLIS).toEqual(['claude', 'codex', 'opencode']);
    expect(AGENT_NAMES).toEqual({ claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode' });
    expect(first.map((a) => a.id)).toEqual(['claude', 'codex', 'opencode']);
    expect(first[1]).toMatchObject({ found: false });
    expect(first[2]).toEqual({ id: 'opencode', found: false, hint: OPENCODE_INSTALL_HINT });
    tick(9_999);
    expect(await detector.available()).toBe(first);
    expect(calls).toHaveLength(1);
    tick(1);
    await detector.available();
    expect(calls).toHaveLength(2);
  });

  it('(brands) `agents`: only those are looked for, and no other program runs', async () => {
    const dir = await tmp();
    for (const name of ['claude', 'codex', 'opencode']) await bin(dir, name);
    const { probe, calls } = probeFor({ claude: { output: '2.1.0 (Claude Code)' }, codex: { output: 'codex-cli 0.159.2' }, opencode: { output: '1.18.34' } });
    const found = await new AgentDetector({ env: { PATH: dir }, probe, agents: ['codex'] }).available();
    expect(found.map((a) => a.id)).toEqual(['codex']);
    expect(calls).toHaveLength(1);
    expect(await new AgentDetector({ env: { PATH: dir }, probe, agents: [] }).available()).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it('refresh bypasses the cache; concurrent callers share one probe', async () => {
    const { detector, calls } = await setup();
    const [a, b, c] = await Promise.all([detector.available(), detector.available(), detector.get('claude')]);
    expect(a).toBe(b);
    expect(c).toBe(a[0]);
    expect(calls).toHaveLength(1);
    await detector.available(true);
    expect(calls).toHaveLength(2);
  });

  it('(OpenCode) invalidate() drops the cache: the next look probes again', async () => {
    const { detector, calls } = await setup();
    await detector.available();
    detector.invalidate();
    await detector.available();
    expect(calls).toHaveLength(2);
  });

  it('(OpenCode) modelSetUp() checks the model now, with the detector\'s environment and project root', async () => {
    const w = await openCodeWorld();
    const detector = new AgentDetector({ env: w.env, projectRoot: w.project, probe: ocProbe({ output: '1.18.34' }) });
    expect(detector.modelSetUp()).toBe(false);
    await fsp.writeFile(path.join(w.project, 'opencode.json'), '{"model": "ollama/qwen3"}');
    expect(detector.modelSetUp()).toBe(true);
  });

  it('sees a CLI installed after the first look once the cache expired', async () => {
    const { dir, detector, tick } = await setup();
    expect((await detector.get('codex')).found).toBe(false);
    await bin(dir, 'codex');
    expect((await detector.get('codex')).found).toBe(false); // cached
    tick(10_000);
    expect((await detector.get('codex')).found).toBe(true);
  });
});

// ---------------------------------------------------------------------------

const PROMPT_DQ = `"${AGENT_PROMPT}"`;

describe('launch command', () => {
  it('maps session shells to quoting families', () => {
    expect(shellFamily('bash', 'linux')).toBe('posix');
    expect(shellFamily('zsh', 'darwin')).toBe('posix');
    expect(shellFamily('sh', 'linux')).toBe('posix');
    expect(shellFamily('default', 'linux')).toBe('posix');
    expect(shellFamily('default', 'win32')).toBe('powershell');
    expect(shellFamily('gitbash', 'win32')).toBe('gitbash');
    expect(shellFamily('cmd', 'win32')).toBe('cmd');
    expect(shellFamily('powershell', 'win32')).toBe('powershell');
    expect(shellFamily('pwsh', 'linux')).toBe('powershell');
  });

  it.each<[TerminalShellKind, NodeJS.Platform]>([
    ['bash', 'linux'],
    ['zsh', 'darwin'],
    ['sh', 'linux'],
    ['default', 'linux'],
    ['gitbash', 'win32'],
    ['cmd', 'win32'],
    ['powershell', 'win32'],
    ['pwsh', 'win32'],
  ])('%s (%s): the spec line — claude/codex "Read AGENTS.md and strictly follow it."', (shell, platform) => {
    expect(agentLaunchCommand('claude', shell, undefined, platform)).toBe(`claude ${PROMPT_DQ}`);
    expect(agentLaunchCommand('codex', shell, undefined, platform)).toBe(`codex ${PROMPT_DQ}`);
  });

  it.each<[TerminalShellKind, NodeJS.Platform]>([
    ['bash', 'linux'],
    ['zsh', 'darwin'],
    ['sh', 'linux'],
    ['default', 'linux'],
    ['gitbash', 'win32'],
    ['cmd', 'win32'],
    ['powershell', 'win32'],
    ['pwsh', 'win32'],
  ])('(OpenCode) %s (%s): opencode --prompt "Read AGENTS.md and strictly follow it." — or plain opencode without the first prompt', (shell, platform) => {
    expect(agentLaunchCommand('opencode', shell, undefined, platform)).toBe(`opencode --prompt ${PROMPT_DQ}`);
    expect(agentLaunchCommand('opencode', shell, undefined, platform, undefined, [], false)).toBe('opencode');
    // the other CLIs take the prompt bare; without it they would start plain too (never asked for)
    expect(agentLaunchCommand('claude', shell, undefined, platform, undefined, [], true)).toBe(`claude ${PROMPT_DQ}`);
  });

  it('(OpenCode) PROMPT_ARGS: the prompt flag is always the last word before the prompt; other flags of a line go before it', () => {
    expect(PROMPT_ARGS).toEqual({ claude: [], codex: [], opencode: ['--prompt'] });
    expect(agentLaunchCommand('opencode', 'bash', '/usr/bin/opencode', 'linux', undefined, ['--model', 'ollama/qwen3'])).toBe(`opencode --model ollama/qwen3 --prompt ${PROMPT_DQ}`);
    expect(agentLaunchCommand('opencode', 'bash', '/usr/bin/opencode', 'linux', undefined, ['--model', 'ollama/qwen3'], false)).toBe('opencode --model ollama/qwen3');
    expect(agentLaunchCommand('codex', 'bash', '/usr/bin/codex', 'linux', undefined, CODEX_HOSTED_SANDBOX_ARGS)).toBe(`codex --sandbox danger-full-access ${PROMPT_DQ}`);
  });

  it('(OpenCode) Windows program words as for Codex: npm opencode.cmd → opencode.cmd in PowerShell; Git Bash: the sh shim, else cmd //c opencode.cmd; opencode.exe → opencode', () => {
    const shim = (p: string) => p === 'C:\\npm\\opencode';
    const none = () => false;
    expect(agentLaunchCommand('opencode', 'powershell', 'C:\\npm\\opencode.cmd', 'win32', shim)).toBe(`opencode.cmd --prompt ${PROMPT_DQ}`);
    expect(agentLaunchCommand('opencode', 'pwsh', 'C:\\npm\\opencode.cmd', 'win32', shim, [], false)).toBe('opencode.cmd');
    expect(agentLaunchCommand('opencode', 'default', 'C:\\npm\\opencode.cmd', 'win32', none)).toBe(`opencode.cmd --prompt ${PROMPT_DQ}`);
    expect(agentLaunchCommand('opencode', 'cmd', 'C:\\npm\\opencode.cmd', 'win32', none)).toBe(`opencode --prompt ${PROMPT_DQ}`);
    expect(agentLaunchCommand('opencode', 'gitbash', 'C:\\npm\\opencode.cmd', 'win32', shim)).toBe(`opencode --prompt ${PROMPT_DQ}`);
    expect(agentLaunchCommand('opencode', 'gitbash', 'C:\\npm\\opencode.cmd', 'win32', none)).toBe(`cmd //c opencode.cmd --prompt ${PROMPT_DQ}`);
    expect(agentLaunchCommand('opencode', 'gitbash', 'C:\\npm\\opencode.cmd', 'win32', none, [], false)).toBe('cmd //c opencode.cmd');
    expect(agentLaunchCommand('opencode', 'powershell', 'C:\\Users\\a\\scoop\\shims\\opencode.exe', 'win32', none)).toBe(`opencode --prompt ${PROMPT_DQ}`);
    expect(agentLaunchCommand('opencode', 'gitbash', 'C:\\ProgramData\\chocolatey\\bin\\opencode.exe', 'win32', none, [], false)).toBe('opencode');
  });

  it('Windows program: .exe → the name; npm .cmd → name.cmd in PowerShell; Git Bash: the sh shim when present, else cmd //c name.cmd', () => {
    const shim = (p: string) => p === 'C:\\npm\\codex';
    const none = () => false;
    expect(programWord('claude', 'powershell', 'C:\\Users\\a\\.local\\bin\\claude.exe', 'win32', none)).toBe('claude');
    expect(programWord('codex', 'powershell', 'C:\\npm\\codex.cmd', 'win32', shim)).toBe('codex.cmd');
    expect(programWord('codex', 'pwsh', 'C:\\npm\\codex.CMD', 'win32', shim)).toBe('codex.cmd');
    expect(programWord('codex', 'default', 'C:\\npm\\codex.bat', 'win32', none)).toBe('codex.bat');
    expect(programWord('codex', 'cmd', 'C:\\npm\\codex.cmd', 'win32', none)).toBe('codex');
    expect(programWord('codex', 'gitbash', 'C:\\npm\\codex.cmd', 'win32', shim)).toBe('codex');
    expect(programWord('codex', 'gitbash', 'C:\\npm\\codex.cmd', 'win32', none)).toBe('cmd //c codex.cmd');
    expect(agentLaunchCommand('claude', 'gitbash', 'C:\\Users\\Ada Lovelace\\bin\\claude.cmd', 'win32', none)).toBe(`cmd //c claude.cmd ${PROMPT_DQ}`);
    expect(programWord('codex', 'bash', '/usr/bin/codex', 'linux', none)).toBe('codex');
    expect(agentLaunchCommand('codex', 'powershell', 'C:\\npm\\codex.cmd', 'win32', none)).toBe(`codex.cmd ${PROMPT_DQ}`);
  });

  it('quoteArgFor: plain words stay bare, double quotes when literal there, else the shell quoting', () => {
    expect(quoteArgFor('bash', 'hello', 'linux')).toBe('hello');
    expect(quoteArgFor('bash', 'a b', 'linux')).toBe('"a b"');
    expect(quoteArgFor('bash', 'cost $5!', 'linux')).toBe(`'cost $5!'`);
    expect(quoteArgFor('bash', `it's "x"`, 'linux')).toBe(`'it'\\''s "x"'`);
    expect(quoteArgFor('powershell', 'a $b', 'win32')).toBe(`'a $b'`);
    expect(quoteArgFor('powershell', 'a `b', 'win32')).toBe("'a `b'");
    expect(quoteArgFor('powershell', 'it’s', 'win32')).toBe(`"it’s"`);
    expect(quoteArgFor('powershell', 'it’s $x', 'win32')).toBe(`'it’’s $x'`);
    expect(quoteArgFor('cmd', '100% a&b', 'win32')).toBe(`"100"^%" a&b"`);
    expect(quoteArgFor('gitbash', 'a\\b c', 'win32')).toBe(`'a\\b c'`);
  });

  /** Words that must survive a trip through a real shell (seeded; no NUL, no newlines). */
  function randomWords(seed: number, count: number): string[] {
    const rng = makeRng(seed);
    const alphabet = [...`abcXYZ 019 '"$\`\\!&|;<>()%^*?[]{}~#=,.:/-_+@`, 'é', '日', '✨', '’'];
    return Array.from({ length: count }, () => Array.from({ length: 1 + rng.int(14) }, () => alphabet[rng.int(alphabet.length)]).join(''));
  }

  it.skipIf(WIN)('POSIX: quoted words reach a real sh unchanged (seeded)', () => {
    const seed = 424242;
    for (const word of [AGENT_PROMPT, ...randomWords(seed, 200)]) {
      const line = `printf '%s' ${quoteArgFor('bash', word, 'linux')}`;
      const out = spawnSync('/bin/sh', ['-c', line], { encoding: 'utf8' });
      expect(out.stdout, `seed ${seed}: ${JSON.stringify(word)} as ${line}`).toBe(word);
    }
  });

  /** (review) The folder an npm-global install lands in, as awkward as a real one can be. */
  const AWKWARD = 'npm global ✨ 100% & (x86) $HOME';

  it.skipIf(WIN)('(review, POSIX; Windows counterpart below) the typed line runs the CLI found in an awkward folder with the prompt as ONE argument in real sh / bash / zsh', async () => {
    const dir = path.join(await tmp(), AWKWARD);
    const cli = await file(path.join(dir, 'codex'), '#!/bin/sh\nprintf \'FAKE argc=%s arg1=[%s]\\n\' "$#" "$1"\n');
    const shells = ['/bin/sh', '/bin/bash', '/bin/zsh', '/usr/bin/zsh'].filter((sh) => fs.existsSync(sh));
    expect(shells.length).toBeGreaterThanOrEqual(2);
    for (const sh of shells) {
      const kind = (path.basename(sh) as TerminalShellKind);
      const line = agentLaunchCommand('codex', kind, cli, 'linux');
      expect(line).toBe(`codex ${PROMPT_DQ}`);
      const out = spawnSync(sh, ['-c', line], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
      expect(out.stdout, `${sh}: ${out.stderr}`).toBe(`FAKE argc=1 arg1=[${AGENT_PROMPT}]\n`);
    }
  });

  it.skipIf(WIN)('(OpenCode, POSIX; Windows counterpart below) the typed line reaches opencode in an awkward folder as exactly two arguments, --prompt and the prompt — or none — in real sh / bash / zsh', async () => {
    const dir = path.join(await tmp(), AWKWARD);
    const cli = await file(path.join(dir, 'opencode'), '#!/bin/sh\nprintf \'FAKE argc=%s arg1=[%s] arg2=[%s]\\n\' "$#" "$1" "$2"\n');
    const shells = ['/bin/sh', '/bin/bash', '/bin/zsh', '/usr/bin/zsh'].filter((sh) => fs.existsSync(sh));
    expect(shells.length).toBeGreaterThanOrEqual(2);
    // the session runs in the project root
    const project = path.join(await tmp(), 'my project ✨ $x %y%');
    await fsp.mkdir(project);
    for (const sh of shells) {
      const kind = path.basename(sh) as TerminalShellKind;
      const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
      const withPrompt = agentLaunchCommand('opencode', kind, cli, 'linux');
      expect(withPrompt).toBe(`opencode --prompt ${PROMPT_DQ}`);
      const out = spawnSync(sh, ['-c', withPrompt], { encoding: 'utf8', env, cwd: project });
      expect(out.stdout, `${sh}: ${out.stderr}`).toBe(`FAKE argc=2 arg1=[--prompt] arg2=[${AGENT_PROMPT}]\n`);
      const plain = agentLaunchCommand('opencode', kind, cli, 'linux', undefined, [], false);
      const out0 = spawnSync(sh, ['-c', plain], { encoding: 'utf8', env, cwd: project });
      expect(out0.stdout, `${sh}: ${out0.stderr}`).toBe('FAKE argc=0 arg1=[] arg2=[]\n');
    }
  });

  it.runIf(WIN)('(OpenCode, Windows) the typed line runs an npm opencode.cmd install from an awkward folder with exactly --prompt and the prompt (or nothing) in real cmd, PowerShell and Git Bash (with and without the sh shim)', async () => {
    const base = await tmp();
    const dir = path.join(base, AWKWARD);
    const project = path.join(base, 'my project ✨ $x %y%');
    await fsp.mkdir(project);
    const cmdFile = await file(path.join(dir, 'opencode.cmd'), '@echo off\r\necho FAKE-CMD arg1=[%~1] arg2=[%~2] arg3=[%~3]\r\n');
    await file(path.join(dir, 'opencode.ps1'), 'Write-Output "PS1-WAS-RUN"\r\n');
    const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ?? 'Path';
    const env = { ...process.env, [pathKey]: `${dir};${process.env[pathKey] ?? ''}` };
    const run = (label: string, exe: string, args: string[], expected: string, opts: object = {}) => {
      const r = spawnSync(exe, args, { encoding: 'utf8', env, cwd: project, timeout: 30_000, windowsHide: true, ...opts });
      const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
      expect(out, label).toContain(expected);
      expect(out, label).not.toContain('PS1-WAS-RUN');
    };
    const two = `FAKE-CMD arg1=[--prompt] arg2=[${AGENT_PROMPT}] arg3=[]`;
    const none = 'FAKE-CMD arg1=[] arg2=[] arg3=[]';
    for (const [firstPrompt, expected] of [[true, two], [false, none]] as const) {
      const cmdLine = agentLaunchCommand('opencode', 'cmd', cmdFile, 'win32', undefined, [], firstPrompt);
      run(`cmd: ${cmdLine}`, 'cmd.exe', ['/d', '/s', '/c', `"${cmdLine}"`], expected, { windowsVerbatimArguments: true });
      const psLine = agentLaunchCommand('opencode', 'powershell', cmdFile, 'win32', undefined, [], firstPrompt);
      expect(psLine).toBe(firstPrompt ? `opencode.cmd --prompt ${PROMPT_DQ}` : 'opencode.cmd');
      run(`powershell: ${psLine}`, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psLine], expected);
    }
    const bash = findGitBash(currentShellSystem());
    expect(bash, 'Git for Windows is installed on the Windows test machine (spec §10)').not.toBeNull();
    for (const [firstPrompt, expected] of [[true, two], [false, none]] as const) {
      const noShim = agentLaunchCommand('opencode', 'gitbash', cmdFile, 'win32', undefined, [], firstPrompt);
      run(`gitbash: ${noShim}`, bash!, ['-c', noShim], expected);
    }
    await file(path.join(dir, 'opencode'), `#!/bin/sh\nexec cmd //c opencode.cmd "$@"\n`);
    for (const [firstPrompt, expected] of [[true, two], [false, none]] as const) {
      const withShim = agentLaunchCommand('opencode', 'gitbash', cmdFile, 'win32', undefined, [], firstPrompt);
      expect(withShim).toBe(firstPrompt ? `opencode --prompt ${PROMPT_DQ}` : 'opencode');
      run(`gitbash (shim): ${withShim}`, bash!, ['-c', withShim], expected);
    }
  }, 90_000);

  it.runIf(WIN)('(review, Windows) the typed line runs an npm .cmd install from an awkward folder with the prompt as ONE argument in real cmd, PowerShell and Git Bash (with and without the sh shim)', async () => {
    const base = await tmp();
    const dir = path.join(base, AWKWARD);
    // the session runs in the project root, never in the CLI's folder (cmd.exe would look there first)
    const project = path.join(base, 'my project ✨ $x %y%');
    await fsp.mkdir(project);
    const cmdFile = await file(path.join(dir, 'codex.cmd'), '@echo off\r\necho FAKE-CMD arg1=[%~1] arg2=[%~2]\r\n');
    // what PowerShell would pick for a bare `codex` (and fail on under the default execution policy)
    await file(path.join(dir, 'codex.ps1'), 'Write-Output "PS1-WAS-RUN"\r\n');
    const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ?? 'Path';
    const env = { ...process.env, [pathKey]: `${dir};${process.env[pathKey] ?? ''}` };
    const expected = `FAKE-CMD arg1=[${AGENT_PROMPT}] arg2=[]`;
    const run = (label: string, file: string, args: string[], opts: object = {}) => {
      const r = spawnSync(file, args, { encoding: 'utf8', env, cwd: project, timeout: 30_000, windowsHide: true, ...opts });
      const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
      expect(out, label).toContain(expected);
      expect(out, label).not.toContain('PS1-WAS-RUN');
    };
    const cmdLine = agentLaunchCommand('codex', 'cmd', cmdFile, 'win32');
    run(`cmd: ${cmdLine}`, 'cmd.exe', ['/d', '/s', '/c', `"${cmdLine}"`], { windowsVerbatimArguments: true });
    const psLine = agentLaunchCommand('codex', 'powershell', cmdFile, 'win32');
    expect(psLine).toBe(`codex.cmd ${PROMPT_DQ}`);
    run(`powershell: ${psLine}`, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psLine]);
    const bash = findGitBash(currentShellSystem());
    expect(bash, 'Git for Windows is installed on the Windows test machine (spec §10)').not.toBeNull();
    const noShim = agentLaunchCommand('codex', 'gitbash', cmdFile, 'win32');
    expect(noShim).toBe(`cmd //c codex.cmd ${PROMPT_DQ}`);
    run(`gitbash: ${noShim}`, bash!, ['-c', noShim]);
    // npm also writes an extensionless sh shim: Git Bash then types the plain name and runs the shim
    await file(path.join(dir, 'codex'), `#!/bin/sh\nexec cmd //c codex.cmd "$@"\n`);
    const withShim = agentLaunchCommand('codex', 'gitbash', cmdFile, 'win32');
    expect(withShim).toBe(`codex ${PROMPT_DQ}`);
    run(`gitbash (shim): ${withShim}`, bash!, ['-c', withShim]);
  }, 60_000);

  it.runIf(WIN)('(Windows) the prompt reaches a program unchanged through real cmd.exe and PowerShell', () => {
    const script = path.join(os.tmpdir(), `hlg-argv-${process.pid}.js`);
    fs.writeFileSync(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
    try {
      const node = `"${process.execPath}"`;
      const cmdLine = `${node} "${script}" ${quoteArgFor('cmd', AGENT_PROMPT, 'win32')}`;
      const cmd = spawnSync('cmd.exe', ['/d', '/s', '/c', `"${cmdLine}"`], { encoding: 'utf8', windowsVerbatimArguments: true });
      expect(JSON.parse(cmd.stdout)).toEqual([AGENT_PROMPT]);
      const psLine = `& ${quoteArgFor('powershell', process.execPath, 'win32')} ${quoteArgFor('powershell', script, 'win32')} ${quoteArgFor('powershell', AGENT_PROMPT, 'win32')}`;
      const ps = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psLine], { encoding: 'utf8' });
      expect(JSON.parse(ps.stdout), ps.stderr).toEqual([AGENT_PROMPT]);
    } finally {
      fs.rmSync(script, { force: true });
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------

describe('parseLaunchRequest', () => {
  it('accepts claude / codex / opencode with whole-number sizes', () => {
    expect(parseLaunchRequest({ agent: 'codex', cols: 120, rows: 40, extra: 1 })).toEqual({ agent: 'codex', cols: 120, rows: 40 });
    expect(parseLaunchRequest({ agent: 'opencode', cols: 80, rows: 24 })).toEqual({ agent: 'opencode', cols: 80, rows: 24 });
  });
  it('(OpenCode) an unknown agent → 400 whose message and hint name all three', () => {
    for (const body of [{ agent: 'gemini', cols: 80, rows: 24 }, { agent: 'OpenCode', cols: 80, rows: 24 }, null]) {
      let err: unknown;
      try {
        parseLaunchRequest(body);
      } catch (e) {
        err = e;
      }
      expect(isStoreError(err) && err.status).toBe(400);
      const hint = (err as StoreError).hint ?? '';
      expect(hint).toContain('"claude" | "codex" | "opencode"');
      if (body) expect((err as Error).message).toBe('"agent" must be one of claude, codex, opencode');
    }
  });
  it('accepts the same sizes as a terminal session (1…1000 for both), so a tall dock can launch an agent', () => {
    expect(parseLaunchRequest({ agent: 'claude', cols: 1000, rows: 1000 })).toEqual({ agent: 'claude', cols: 1000, rows: 1000 });
    expect(() => parseLaunchRequest({ agent: 'claude', cols: 80, rows: 1001 })).toThrow(/between 1 and 1000/);
    expect(() => parseLaunchRequest({ agent: 'claude', cols: 1001, rows: 24 })).toThrow(/between 1 and 1000/);
  });
  it.each([
    [null],
    [[]],
    ['claude'],
    [{}],
    [{ agent: 'gemini', cols: 80, rows: 24 }],
    [{ agent: 'Claude', cols: 80, rows: 24 }],
    [{ agent: 'claude', rows: 24 }],
    [{ agent: 'claude', cols: 0, rows: 24 }],
    [{ agent: 'claude', cols: 80.5, rows: 24 }],
    [{ agent: 'claude', cols: '80', rows: 24 }],
    [{ agent: 'claude', cols: 80, rows: 100000 }],
    [{ agent: 'claude', cols: 80, rows: Number.NaN }],
  ])('refuses %j with a 400', (body) => {
    let err: unknown;
    try {
      parseLaunchRequest(body);
    } catch (e) {
      err = e;
    }
    expect(isStoreError(err) && err.status).toBe(400);
  });
});

const terminal: TerminalInfo = { id: 't1', title: 'Claude Code', kind: 'agent', agent: 'claude', shell: 'bash', cols: 80, rows: 24, running: true, createdAt: '2026-09-30T00:00:00.000Z' };
const shellOf = (kind: TerminalShellKind): ResolvedShell => ({ kind, file: '/bin/sh', args: [], title: kind });

/** The launcher routes on an express app with a probing detector and a recording session factory (tests below). */
async function app(
  opts: {
    claude?: Partial<VersionOutput> | 'missing';
    codex?: Partial<VersionOutput> | 'missing';
    opencode?: Partial<VersionOutput> | 'missing';
    env?: NodeJS.ProcessEnv;
    projectRoot?: string;
    loginHints?: boolean;
    shell?: TerminalShellKind;
    createSession?: (r: CreateSessionOptions) => Promise<TerminalInfo>;
    /** *(halugraph AI)* The hosted server's halugraph AI files, the hosted flag, the files that exist, the default shell. */
    halugraphAi?: HalugraphAiDeps;
    hosted?: boolean;
    files?: readonly string[];
    defaultShell?: TerminalShellKind | null;
    /** *(brands)* The AIs the site offers. */
    offer?: readonly OfferedAi[];
    /** *(auto start)* */
    autoStart?: AutoStartDeps;
    agentFiles?: () => Promise<AgentFilesInfo | null>;
  } = {},
) {
  const dir = await tmp();
  if (opts.claude !== 'missing') await bin(dir, 'claude');
  if (opts.codex !== 'missing') await bin(dir, 'codex');
  if (opts.opencode !== 'missing') await bin(dir, 'opencode');
  const outputs: Record<string, Partial<VersionOutput>> = {
    claude: opts.claude && opts.claude !== 'missing' ? opts.claude : { output: '2.1.285 (Claude Code)' },
    codex: opts.codex && opts.codex !== 'missing' ? opts.codex : { output: 'codex-cli 0.159.2' },
    opencode: opts.opencode && opts.opencode !== 'missing' ? opts.opencode : { output: '1.18.34' },
  };
  const { probe, calls } = probeFor(outputs);
  const files = new Set(opts.files ?? []);
  const detector = new AgentDetector({
    env: { PATH: dir, ...opts.env },
    probe,
    projectRoot: opts.projectRoot,
    loginHints: opts.loginHints,
    ...(opts.halugraphAi ? { halugraphAi: opts.halugraphAi, isRegularFile: (p: string) => files.has(p) } : {}),
  });
  const sessions: { opts: CreateSessionOptions; typed: string }[] = [];
  const a = express();
  a.use(express.json());
  a.use(
    '/api/agents',
    registerAgentRoutes(express.Router(), {
      detector,
      platform: 'linux',
      ...(opts.hosted ? { hosted: true } : {}),
      ...(opts.offer ? { offer: opts.offer } : {}),
      ...(opts.autoStart ? { autoStart: opts.autoStart } : {}),
      ...(opts.agentFiles ? { agentFiles: opts.agentFiles } : {}),
      ...(opts.defaultShell !== undefined ? { defaultShell: () => opts.defaultShell ?? null } : {}),
      createSession:
        opts.createSession ??
        (async (o) => {
          const typed = typeof o.initialCommand === 'function' ? o.initialCommand(shellOf(opts.shell ?? 'bash')) : (o.initialCommand ?? '');
          sessions.push({ opts: o, typed });
          return { ...terminal, title: o.title ?? '', agent: o.agent, cols: o.cols, rows: o.rows, ...(o.ai ? { ai: o.ai } : {}), ...(o.aiModel ? { aiModel: o.aiModel } : {}), ...(o.auto ? { auto: o.auto } : {}) };
        }),
    }),
  );
  a.use(((err, _req, res, _next) => {
    if (isStoreError(err)) res.status(err.status).json(err.hint ? { error: err.message, hint: err.hint } : { error: err.message });
    else res.status(500).json({ error: String(err) });
  }) as express.ErrorRequestHandler);
  return { app: a, sessions, calls, dir, detector };
}

describe('(brands, spec §13.18) agent routes on a site with a list of AIs', () => {
  const launch = (a: express.Express, body: object) => request(a).post('/api/agents/launch').send({ cols: 80, rows: 24, ...body });
  const NONE = 'This site has no AI agent at the moment.';

  it.each<[readonly OfferedAi[], object, string, string]>([
    [['claude'], { agent: 'codex' }, 'Codex is not offered on this site', 'Choose one of: Claude Code.'],
    [['codex', 'opencode'], { agent: 'claude' }, 'Claude Code is not offered on this site', 'Choose one of: Codex, OpenCode.'],
    [['claude'], { agent: 'opencode' }, 'OpenCode is not offered on this site', 'Choose one of: Claude Code.'],
    [['site', 'claude'], { agent: 'opencode' }, 'OpenCode with your own AI is not offered on this site', 'Choose one of: halugraph AI, Claude Code.'],
    [['opencode'], { agent: 'opencode', ai: 'halugraph' }, 'This AI is not offered on this site', 'Choose one of: OpenCode.'],
    [[], { agent: 'codex' }, 'Codex is not offered on this site', NONE],
    [[], { agent: 'opencode', ai: 'halugraph' }, 'This AI is not offered on this site', NONE],
  ])('%j refuses %j: 409 (403 is an old terminal token), before any program runs; no session', async (offer, body, error, hint) => {
    const { app: a, sessions, calls } = await app({ offer, hosted: true });
    const r = await launch(a, body);
    expect([r.status, r.body]).toEqual([409, { error, hint }]);
    expect(sessions).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('an offered one starts as before; a bad body is still a 400', async () => {
    const { app: a, sessions } = await app({ offer: ['claude'], hosted: true });
    expect((await launch(a, { agent: 'claude' })).status).toBe(200);
    expect(sessions).toHaveLength(1);
    expect((await launch(a, { agent: 'gemini' })).status).toBe(400);
  });

  it('GET /available says the list; without one the field is absent', async () => {
    for (const offer of [['site'], []] as const) expect((await request((await app({ offer })).app).get('/api/agents/available')).body.offered).toEqual(offer);
    expect((await request((await app()).app).get('/api/agents/available')).body).not.toHaveProperty('offered');
  });

  it.each<[readonly OfferedAi[], AgentCli[]]>([
    [['site'], ['opencode']],
    [['claude'], ['claude']],
    [['opencode', 'site', 'codex'], ['codex', 'opencode']],
    [[], []],
  ])('agentLauncher looks only for the programs of %j', async (offer, want) => {
    const saved = process.env.HALUGRAPH_AGENT_PATH;
    process.env.HALUGRAPH_AGENT_PATH = await tmp(); // no program is there: nothing real can run
    try {
      const a = express();
      const router = express.Router();
      agentLauncher({ offer, hosted: true })(router, { manager: { createSession: vi.fn() } } as unknown as TerminalAccess);
      a.use('/api/agents', router);
      const r = await request(a).get('/api/agents/available');
      expect((r.body.agents as AgentCliInfo[]).map((x) => [x.id, x.found])).toEqual(want.map((id) => [id, false]));
      expect(r.body.offered).toEqual(offer);
    } finally {
      if (saved === undefined) delete process.env.HALUGRAPH_AGENT_PATH;
      else process.env.HALUGRAPH_AGENT_PATH = saved;
    }
  });
});

describe('agent routes (registerAgentRoutes)', () => {
  it('GET /api/agents/available lists the three CLIs, uncached by the browser; ?refresh=1 looks again', async () => {
    const { app: a, calls } = await app({ codex: 'missing' });
    const res = await request(a).get('/api/agents/available');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const agents = res.body.agents as AgentCliInfo[];
    expect(agents.map((x) => [x.id, x.found, x.version, x.firstPrompt])).toEqual([
      ['claude', true, '2.1.285', undefined],
      ['codex', false, undefined, undefined],
      ['opencode', true, '1.18.34', false], // no model in this environment
    ]);
    await request(a).get('/api/agents/available');
    expect(calls).toHaveLength(2);
    await request(a).get('/api/agents/available?refresh=1');
    expect(calls).toHaveLength(4);
  });

  it('(OpenCode) a launch types `opencode --prompt "…"` with a model set up, plain `opencode` without one; titled OpenCode', async () => {
    const withModel = await app({ env: { OPENCODE_AUTH_CONTENT: '{"x":{}}' } });
    const res = await request(withModel.app).post('/api/agents/launch').send({ agent: 'opencode', cols: 90, rows: 25 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.terminal).toMatchObject({ agent: 'opencode', title: 'OpenCode' });
    expect(withModel.sessions[0].opts).toMatchObject({ kind: 'agent', agent: 'opencode', title: 'OpenCode', cols: 90, rows: 25 });
    expect(withModel.sessions[0].typed).toBe(`opencode --prompt ${PROMPT_DQ}`);
    // the answer says whether the line carried the first prompt (absent: it did)
    expect(res.body).not.toHaveProperty('firstPrompt');
    const noModel = await app({ shell: 'zsh' });
    const plain = await request(noModel.app).post('/api/agents/launch').send({ agent: 'opencode', cols: 80, rows: 24 });
    expect(plain.status).toBe(200);
    expect(noModel.sessions[0].typed).toBe('opencode');
    expect(plain.body).toMatchObject({ terminal: { agent: 'opencode' }, firstPrompt: false });
  });

  it('(OpenCode) the model is checked again at launch time: one set up after detection gets --prompt (and the cached list is dropped), one removed gets the plain line', async () => {
    const w = await openCodeWorld();
    const { app: a, sessions, calls } = await app({ env: { HOME: w.home, USERPROFILE: w.home }, projectRoot: w.project });
    const before = (await request(a).get('/api/agents/available')).body.agents as AgentCliInfo[];
    expect(before[2]).toMatchObject({ id: 'opencode', firstPrompt: false, modelHint: OPENCODE_NO_MODEL_HINT });
    expect(before[2].hint).toBeUndefined();
    // the artist runs `opencode auth login` in a terminal tab, then clicks Start within the cache's 10 s
    const dataDir = path.join(w.home, '.local', 'share', 'opencode');
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.writeFile(path.join(dataDir, 'auth.json'), '{"github-copilot":{"type":"oauth"}}');
    expect((await request(a).post('/api/agents/launch').send({ agent: 'opencode', cols: 80, rows: 24 })).status).toBe(200);
    expect(sessions[0].typed).toBe(`opencode --prompt ${PROMPT_DQ}`);
    const probes = calls.length;
    const after = (await request(a).get('/api/agents/available')).body.agents as AgentCliInfo[];
    expect(calls.length, 'the stale list was dropped').toBeGreaterThan(probes);
    expect(after[2].firstPrompt).toBeUndefined();
    expect(after[2].hint).toBeUndefined();
    expect(after[2].modelHint).toBeUndefined();
    // and back: the sign-in removed before Start → the plain line
    await fsp.rm(path.join(dataDir, 'auth.json'));
    expect((await request(a).post('/api/agents/launch').send({ agent: 'opencode', cols: 80, rows: 24 })).status).toBe(200);
    expect(sessions[1].typed).toBe('opencode');
    expect(((await request(a).get('/api/agents/available')).body.agents as AgentCliInfo[])[2].firstPrompt).toBe(false);
  });

  it('(OpenCode) 409 with the hint for a missing, an outdated (0.0.55) and a broken OpenCode; nothing is started', async () => {
    const missing = await app({ opencode: 'missing' });
    const r1 = await request(missing.app).post('/api/agents/launch').send({ agent: 'opencode', cols: 80, rows: 24 });
    expect(r1.status).toBe(409);
    expect(r1.body.error).toBe('OpenCode (`opencode`) was not found on the PATH of the halugraph server');
    expect(r1.body.hint).toBe(OPENCODE_INSTALL_HINT);
    const old = await app({ opencode: { output: '0.0.55' } });
    const r2 = await request(old.app).post('/api/agents/launch').send({ agent: 'opencode', cols: 80, rows: 24 });
    expect(r2.status).toBe(409);
    expect(r2.body.error).toMatch(/^OpenCode 0\.0\.55 at .*opencode(\.exe)? is outdated$/);
    expect(r2.body.hint).toBe(OPENCODE_OUTDATED_HINT);
    const broken = await app({ opencode: { output: PLACEHOLDER_TEXT, code: 1 } });
    const r3 = await request(broken.app).post('/api/agents/launch').send({ agent: 'opencode', cols: 80, rows: 24 });
    expect(r3.status).toBe(409);
    expect(r3.body.error).toMatch(/^OpenCode at .*opencode(\.exe)? cannot be used$/);
    expect(r3.body.hint).toBe(OPENCODE_REINSTALL_HINT);
    expect([...missing.sessions, ...old.sessions, ...broken.sessions]).toEqual([]);
  });

  it('(OpenCode, review) a preview build (0.0.0-beta-…) is not refused: the launch starts it', async () => {
    const preview = await app({ opencode: { output: '0.0.0-beta-202608110357\n' }, env: { OPENCODE_AUTH_CONTENT: '{"x":{}}' } });
    const res = await request(preview.app).post('/api/agents/launch').send({ agent: 'opencode', cols: 80, rows: 24 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(preview.sessions[0].typed).toBe(`opencode --prompt ${PROMPT_DQ}`);
  });

  it('POST /api/agents/launch creates an agent session titled after the agent, typing the command for the shell it runs', async () => {
    const { app: a, sessions } = await app();
    const res = await request(a).post('/api/agents/launch').send({ agent: 'codex', cols: 100, rows: 30 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.terminal).toMatchObject({ id: 't1', agent: 'codex', title: 'Codex', cols: 100, rows: 30 });
    expect(sessions).toHaveLength(1);
    expect(sessions[0].opts).toMatchObject({ kind: 'agent', agent: 'codex', title: 'Codex', cols: 100, rows: 30 });
    expect(sessions[0].opts.shell).toBeUndefined(); // the default shell
    expect(sessions[0].typed).toBe(`codex ${PROMPT_DQ}`);
  });

  it('409 with the install hint when the CLI is missing; 409 with the update hint for the obsolete codex', async () => {
    const { app: a, sessions } = await app({ claude: 'missing', codex: { output: '0.1.2504251709' } });
    const missing = await request(a).post('/api/agents/launch').send({ agent: 'claude', cols: 80, rows: 24 });
    expect(missing.status).toBe(409);
    expect(missing.body.error).toMatch(/Claude Code .*not found/);
    expect(missing.body.hint).toBe(CLAUDE_INSTALL_HINT);
    const old = await request(a).post('/api/agents/launch').send({ agent: 'codex', cols: 80, rows: 24 });
    expect(old.status).toBe(409);
    expect(old.body.error).toMatch(/Codex 0\.1\.2504251709 .* is outdated/);
    expect(old.body.hint).toContain('npm i -g @openai/codex@latest');
    expect(sessions).toEqual([]);
  });

  it('a CLI installed after a cached "missing" can be launched at once (launch looks again before refusing)', async () => {
    const { app: a, dir, sessions } = await app({ claude: 'missing' });
    expect((await request(a).get('/api/agents/available')).body.agents[0].found).toBe(false);
    await bin(dir, 'claude');
    const res = await request(a).post('/api/agents/launch').send({ agent: 'claude', cols: 80, rows: 24 });
    expect(res.status).toBe(200);
    expect(sessions[0].typed).toBe(`claude ${PROMPT_DQ}`);
  });

  it('400 on a bad body; errors of the session factory pass through (e.g. 503 terminals unavailable)', async () => {
    const { app: a } = await app({
      createSession: async () => {
        throw new StoreError(503, 'terminals are unavailable', 'no PTY backend');
      },
    });
    expect((await request(a).post('/api/agents/launch').send({ agent: 'claude' })).status).toBe(400);
    expect((await request(a).post('/api/agents/launch').send([1])).status).toBe(400);
    const res = await request(a).post('/api/agents/launch').send({ agent: 'claude', cols: 80, rows: 24 });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'terminals are unavailable', hint: 'no PTY backend' });
  });

  it('a found CLI whose version could not be read can still be launched', async () => {
    const { app: a, sessions } = await app({ codex: { timedOut: true, code: null } });
    expect((await request(a).post('/api/agents/launch').send({ agent: 'codex', cols: 80, rows: 24 })).status).toBe(200);
    expect(sessions).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------

/**
 * Fake `claude` / `codex` for the real-server test: `--version` answers like the real CLI, anything else
 * prints its first argument between markers (POSIX sh script; Windows .cmd, the npm install layout).
 */
async function fakeAgentCli(dir: string, agent: AgentCli, version: string): Promise<void> {
  const tag = `FAKE-${agent.toUpperCase()}`;
  // (OpenCode) its line has two arguments (--prompt and the prompt) or none
  const two = agent === 'opencode';
  if (WIN) {
    await file(path.join(dir, `${agent}.cmd`), ['@echo off', 'if "%~1"=="--version" goto version', `echo ${tag} arg1=[%~1]${two ? ' arg2=[%~2]' : ''}`, 'exit /b 0', ':version', `echo ${version}`, ''].join('\r\n'));
  } else {
    await file(path.join(dir, agent), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo '${version}'; exit 0; fi\nprintf '${tag} argc=%s arg1=[%s]${two ? ' arg2=[%s]' : ''}\\n' "$#" "$1"${two ? ' "$2"' : ''}\n`);
  }
}

/**
 * *(OpenCode)* The guard environment of a test server (spec §11.9): a real `opencode` reached by mistake can neither
 * update itself nor talk to OpenCode Zen, and none of the developer's model credentials leak into the launcher's
 * model check. Returns the restore function.
 */
function applyOpenCodeGuard(): () => void {
  const saved = new Map<string, string | undefined>();
  const set = (k: string, v: string | undefined) => {
    if (!saved.has(k)) saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  for (const k of Object.keys(process.env)) if (/_API_KEY$/i.test(k)) set(k, undefined);
  for (const k of ['OPENCODE_AUTH_CONTENT', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) set(k, undefined);
  set('OPENCODE_DISABLE_AUTOUPDATE', '1');
  set('OPENCODE_DISABLE_MODELS_FETCH', '1');
  set('OPENCODE_CONFIG_CONTENT', '{"disabled_providers":["opencode"]}');
  return () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

describe('agentLauncher() in a real server (real PTY, real shell, fake CLIs on PATH)', () => {
  const running: RunningServer[] = [];
  const sockets: WebSocket[] = [];
  const savedPath = { PATH: process.env.PATH, Path: process.env.Path, home: process.env.HALUGRAPH_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  let s: RunningServer;
  let token: string;
  let base: string;
  let root: string;
  let restoreGuard: () => void = () => undefined;

  beforeAll(async () => {
    base = await tmp('hlg-agents-srv-');
    const fakes = path.join(base, 'fake agents ✨');
    await fakeAgentCli(fakes, 'claude', '2.1.285 (Claude Code)');
    await fakeAgentCli(fakes, 'codex', '0.1.2504251709');
    await fakeAgentCli(fakes, 'opencode', '1.18.34');
    restoreGuard = applyOpenCodeGuard();
    // the server's PATH (detection) is the shells' PATH too: prepend the fakes for this worker only
    const key = WIN ? Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ?? 'Path' : 'PATH';
    process.env[key] = `${fakes}${path.delimiter}${process.env[key] ?? ''}`;
    process.env.HALUGRAPH_HOME = path.join(base, 'hlghome');
    // The shells must not read the user's profile: one that puts a real `claude` before the fakes (seen:
    // ~/.bashrc prepending ~/.local/bin) made this test start the REAL Claude Code. Like the e2e harness,
    // HOME is the test's own (empty) world — for the server and so for every shell it starts.
    process.env.HOME = base;
    // (OpenCode) the model check reads OpenCode's files under the home folder: USERPROFILE on Windows
    if (WIN) process.env.USERPROFILE = base;
    const cfg = path.join(base, 'gitconfig');
    await fsp.writeFile(cfg, '');
    const env = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: base, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
    const uiDir = path.join(base, 'ui');
    await file(path.join(uiDir, 'index.html'), '<!doctype html><html><head><title>halugraph</title></head><body></body></html>', 0o644);
    root = path.join(base, 'proj ✨');
    // no terminalPlugins: server.ts's own launcher (with the project root: the OpenCode config check)
    s = await startServer({ root, port: 0, uiDir, git: { env } });
    running.push(s);
    const html = await (await fetch(s.url)).text();
    token = /<meta name="halugraph-terminal-token" content="([^"]+)">/.exec(html)![1];
  }, 60_000);

  afterAll(async () => {
    for (const ws of sockets) ws.terminate();
    await Promise.all(running.map((r) => r.close()));
    for (const [k, v] of [['PATH', savedPath.PATH], ['Path', savedPath.Path], ['HALUGRAPH_HOME', savedPath.home], ['HOME', savedPath.HOME], ['USERPROFILE', savedPath.USERPROFILE]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    restoreGuard();
  });

  const call = (p: string, init: RequestInit = {}, withToken = true) =>
    fetch(new URL(p, s.url), { ...init, headers: { 'content-type': 'application/json', ...(withToken ? { [TERMINAL_TOKEN_HEADER]: token } : {}) } });

  /**
   * Where a session's shell finds `program`, asked the way a session starts it (login, interactive: its
   * profile files run) with a session's environment. The launch test refuses to launch unless it is the
   * fake — a test must never start a real agent (AGENTS.md).
   */
  function shellFinds(program: string): string {
    const shell = resolveShell('default');
    const env = terminalEnv(process.env, shell, { url: s.url, root: base });
    const family = shellFamily(shell.kind);
    const args =
      family === 'powershell'
        ? [...shell.args, '-NonInteractive', '-Command', `(Get-Command ${program} -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source`]
        : family === 'cmd'
          ? ['/d', '/c', `where ${program}`]
          : [...shell.args, ...(shell.args.includes('-i') ? [] : ['-i']), '-c', `command -v ${program}`];
    const r = spawnSync(shell.file, args, { env, cwd: base, encoding: 'utf8', timeout: 30_000, windowsHide: true });
    return (r.stdout ?? '').trim().split(/\r?\n/).pop() ?? '';
  }

  it('lists the CLIs only with the terminal token', async () => {
    expect((await call('api/agents/available', {}, false)).status).toBe(403);
    const res = await call('api/agents/available');
    expect(res.status).toBe(200);
    const { agents } = (await res.json()) as { agents: AgentCliInfo[] };
    expect(agents[0]).toMatchObject({ id: 'claude', found: true, version: '2.1.285' });
    expect(path.basename(agents[0].path!)).toBe(WIN ? 'claude.cmd' : 'claude');
    expect(agents[1]).toMatchObject({ id: 'codex', found: true, outdated: true, hint: CODEX_OUTDATED_HINT });
    // (OpenCode) the seeded project has its opencode.json; this world has no model
    // (halugraph AI) a local server: the no-model hint as `modelHint`, never `halugraphAi`
    expect(agents[2]).toEqual({ id: 'opencode', found: true, path: agents[2].path, version: '1.18.34', firstPrompt: false, modelHint: OPENCODE_NO_MODEL_HINT });
    expect(fs.statSync(path.join(root, 'opencode.json')).isFile()).toBe(true);
  });

  /** Launch through the real server and collect what its terminal prints. */
  async function launchAndRead(agent: AgentCli): Promise<{ terminal: TerminalInfo; plain: () => string }> {
    const res = await call('api/agents/launch', { method: 'POST', body: JSON.stringify({ agent, cols: 100, rows: 30 }) });
    const body = (await res.json()) as { terminal: TerminalInfo };
    expect(res.status, JSON.stringify(body)).toBe(200);
    const u = new URL(`ws/terminal/${encodeURIComponent(body.terminal.id)}`, s.url.replace(/^http/, 'ws'));
    u.searchParams.set('token', token);
    const ws = new WebSocket(u.href, { origin: new URL(s.url).origin });
    sockets.push(ws);
    let out = '';
    ws.on('message', (data, isBinary) => {
      if (isBinary) out += Buffer.from(data as Buffer).toString('utf8');
    });
    return { terminal: body.terminal, plain: () => stripAnsi(out).replace(/\r/g, '') };
  }

  it('(OpenCode) launching opencode: no model in this world → plain `opencode` (no argument); a model set up meanwhile → exactly --prompt and the prompt', async () => {
    const found = shellFinds(WIN ? 'opencode.cmd' : 'opencode');
    expect(found, `the terminal's shell finds "${found}", not the fake: refusing to launch (a test never starts a real agent)`).toContain('fake agents');
    const first = await launchAndRead('opencode');
    expect(first.terminal).toMatchObject({ kind: 'agent', agent: 'opencode', title: 'OpenCode' });
    const none = WIN ? 'FAKE-OPENCODE arg1=[] arg2=[]' : 'FAKE-OPENCODE argc=0 arg1=[] arg2=[]';
    expect(await until(() => first.plain().includes(none), 20_000), first.plain().slice(-800)).toBe(true);
    // `opencode auth login` writes OpenCode's auth.json in the (test world's) home folder
    const dataDir = path.join(base, '.local', 'share', 'opencode');
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.writeFile(path.join(dataDir, 'auth.json'), '{"github-copilot":{"type":"oauth","refresh":"x"}}');
    try {
      const second = await launchAndRead('opencode');
      const two = WIN ? `FAKE-OPENCODE arg1=[--prompt] arg2=[${AGENT_PROMPT}]` : `FAKE-OPENCODE argc=2 arg1=[--prompt] arg2=[${AGENT_PROMPT}]`;
      expect(await until(() => second.plain().includes(two), 20_000), second.plain().slice(-800)).toBe(true);
      const { agents } = (await (await call('api/agents/available')).json()) as { agents: AgentCliInfo[] };
      expect(agents[2].firstPrompt).toBeUndefined();
      expect(agents[2].hint).toBeUndefined();
      expect(agents[2].modelHint).toBeUndefined();
    } finally {
      await fsp.rm(path.join(dataDir, 'auth.json'), { force: true });
    }
  }, 60_000);

  it('(OpenCode) server.ts gives the launcher the project root: without opencode.json the OpenCode card says so (refreshed with the detection)', async () => {
    const config = path.join(root, 'opencode.json');
    const saved = await fsp.readFile(config);
    await fsp.rm(config);
    try {
      const { agents } = (await (await call('api/agents/available?refresh=1')).json()) as { agents: AgentCliInfo[] };
      expect(agents[2].hint).toBe(OPENCODE_NO_CONFIG_HINT);
      expect(agents[2].modelHint).toBe(OPENCODE_NO_MODEL_HINT);
      expect(shownHint(agents[2])).toBe(`${OPENCODE_NO_CONFIG_HINT} ${OPENCODE_NO_MODEL_HINT}`);
      expect(agents[0].hint).toBeUndefined();
    } finally {
      await fsp.writeFile(config, saved);
    }
    const { agents } = (await (await call('api/agents/available?refresh=1')).json()) as { agents: AgentCliInfo[] };
    expect(agents[2].hint).toBeUndefined();
    expect(agents[2].modelHint).toBe(OPENCODE_NO_MODEL_HINT);
  });

  it('launching claude opens an agent tab whose shell runs the CLI with the prompt as ONE argument, and stays usable', async () => {
    // Windows: the launch line names claude.cmd (PowerShell, or `cmd //c claude.cmd` from Git Bash: programWord)
    const found = shellFinds(WIN ? 'claude.cmd' : 'claude');
    expect(found, `the terminal's shell finds "${found}", not the fake: refusing to launch (a test never starts a real agent)`).toContain('fake agents');
    const res = await call('api/agents/launch', { method: 'POST', body: JSON.stringify({ agent: 'claude', cols: 100, rows: 30 }) });
    const body = (await res.json()) as { terminal: TerminalInfo };
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.terminal).toMatchObject({ kind: 'agent', agent: 'claude', title: 'Claude Code', cols: 100, rows: 30, running: true });
    const u = new URL(`ws/terminal/${encodeURIComponent(body.terminal.id)}`, s.url.replace(/^http/, 'ws'));
    u.searchParams.set('token', token);
    const ws = new WebSocket(u.href, { origin: new URL(s.url).origin });
    sockets.push(ws);
    let out = '';
    ws.on('message', (data, isBinary) => {
      if (isBinary) out += Buffer.from(data as Buffer).toString('utf8');
    });
    const plain = () => stripAnsi(out).replace(/\r/g, '');
    const expected = WIN ? `FAKE-CLAUDE arg1=[${AGENT_PROMPT}]` : `FAKE-CLAUDE argc=1 arg1=[${AGENT_PROMPT}]`;
    expect(await until(() => plain().includes(expected), 20_000), plain().slice(-800)).toBe(true);
    // the tab is a shell: after the CLI returned, it still runs commands
    ws.send(Buffer.from('echo still-$((6*7))\r'));
    if (!WIN || /bash/i.test(body.terminal.shell)) expect(await until(() => plain().includes('still-42'), 10_000), plain().slice(-800)).toBe(true);
    const list = (await (await call('api/terminals')).json()) as { terminals: TerminalInfo[] };
    expect(list.terminals.find((t) => t.id === body.terminal.id)).toMatchObject({ kind: 'agent', agent: 'claude' });
  }, 40_000);

  it('the obsolete codex is refused with 409 and the update hint; nothing is started', async () => {
    const before = ((await (await call('api/terminals')).json()) as { terminals: TerminalInfo[] }).terminals.length;
    const res = await call('api/agents/launch', { method: 'POST', body: JSON.stringify({ agent: 'codex', cols: 80, rows: 24 }) });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { hint: string }).hint).toContain('npm i -g @openai/codex@latest');
    expect(((await (await call('api/terminals')).json()) as { terminals: TerminalInfo[] }).terminals.length).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// *(M7)* hosted mode (spec §13.1, §13.4): Codex without its own sandbox; the device-auth hint
// ---------------------------------------------------------------------------

describe('(M7) hosted mode — Codex', () => {
  it('the launch line gains --sandbox danger-full-access before the prompt, in every shell family', () => {
    expect(CODEX_HOSTED_SANDBOX_ARGS).toEqual(['--sandbox', 'danger-full-access']);
    expect(agentLaunchCommand('codex', 'bash', '/usr/bin/codex', 'linux', undefined, CODEX_HOSTED_SANDBOX_ARGS)).toBe(`codex --sandbox danger-full-access ${PROMPT_DQ}`);
    expect(agentLaunchCommand('codex', 'zsh', '/usr/bin/codex', 'linux', undefined, CODEX_HOSTED_SANDBOX_ARGS)).toBe(`codex --sandbox danger-full-access ${PROMPT_DQ}`);
    expect(agentLaunchCommand('codex', 'powershell', 'C:\\npm\\codex.cmd', 'win32', () => false, CODEX_HOSTED_SANDBOX_ARGS)).toBe(`codex.cmd --sandbox danger-full-access ${PROMPT_DQ}`);
    expect(agentLaunchCommand('codex', 'gitbash', 'C:\\npm\\codex.cmd', 'win32', () => false, CODEX_HOSTED_SANDBOX_ARGS)).toBe(`cmd //c codex.cmd --sandbox danger-full-access ${PROMPT_DQ}`);
    expect(agentLaunchCommand('codex', 'cmd', 'C:\\npm\\codex.exe', 'win32', () => false, CODEX_HOSTED_SANDBOX_ARGS)).toBe(`codex --sandbox danger-full-access ${PROMPT_DQ}`);
    // without extra arguments: unchanged
    expect(agentLaunchCommand('codex', 'bash', '/usr/bin/codex', 'linux')).toBe(`codex ${PROMPT_DQ}`);
  });

  it.skipIf(WIN)('(POSIX; the Windows forms are covered by the quoting tests above) the line reaches a real sh as three arguments', async () => {
    const dir = path.join(await tmp(), 'bin ✨');
    await file(path.join(dir, 'codex'), '#!/bin/sh\nprintf \'argc=%s [%s] [%s] [%s]\\n\' "$#" "$1" "$2" "$3"\n');
    const line = agentLaunchCommand('codex', 'sh', path.join(dir, 'codex'), 'linux', undefined, CODEX_HOSTED_SANDBOX_ARGS);
    const out = spawnSync('/bin/sh', ['-c', line], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    expect(out.stdout).toBe(`argc=3 [--sandbox] [danger-full-access] [${AGENT_PROMPT}]\n`);
  });

  it('codexAuthFile: $CODEX_HOME/auth.json, else ~/.codex/auth.json (USERPROFILE on Windows); null without a home', () => {
    expect(codexAuthFile({ HOME: '/home/artist' }, 'linux')).toBe(path.posix.join('/home/artist', '.codex', 'auth.json'));
    expect(codexAuthFile({ HOME: '/home/artist', CODEX_HOME: '/data/codex ✨' }, 'linux')).toBe(path.posix.join('/data/codex ✨', 'auth.json'));
    expect(codexAuthFile({ USERPROFILE: 'C:\\Users\\Ada Lovelace' }, 'win32')).toBe(path.win32.join('C:\\Users\\Ada Lovelace', '.codex', 'auth.json'));
    expect(codexAuthFile({}, 'linux')).toBeNull();
    expect(codexAuthFile({ HOME: '' }, 'linux')).toBeNull();
  });

  it('detectAgent with the login check: the device-auth hint while auth.json is missing; gone once it exists; never for claude or a missing / outdated codex', async () => {
    const dir = await tmp('hlg agents hosted ✨ ');
    const home = path.join(dir, 'home');
    await fsp.mkdir(home);
    await bin(dir, 'claude');
    await bin(dir, 'codex');
    const env = { PATH: dir, HOME: home, USERPROFILE: home };
    const { probe } = probeFor({ claude: { output: '2.1.285 (Claude Code)' }, codex: { output: 'codex-cli 0.159.2' } });
    const codex = await detectAgent('codex', { env, probe, loginHints: true });
    expect(codex).toMatchObject({ found: true, version: '0.159.2', hint: CODEX_DEVICE_AUTH_HINT });
    expect(codex.outdated).toBeUndefined();
    expect(CODEX_DEVICE_AUTH_HINT).toContain('codex login --device-auth');
    expect((await detectAgent('claude', { env, probe, loginHints: true })).hint).toBeUndefined();
    expect((await detectAgent('codex', { env, probe })).hint).toBeUndefined(); // local mode: no check
    await fsp.mkdir(path.join(home, '.codex'));
    await fsp.writeFile(path.join(home, '.codex', 'auth.json'), '{}');
    expect((await detectAgent('codex', { env, probe, loginHints: true })).hint).toBeUndefined();
    await fsp.rm(path.join(home, '.codex'), { recursive: true });
    const outdated = await detectAgent('codex', { env, probe: probeFor({ codex: { output: '0.1.2504251709' } }).probe, loginHints: true });
    expect(outdated.hint).toBe(CODEX_OUTDATED_HINT);
    expect((await detectAgent('codex', { env: { PATH: '', HOME: home }, loginHints: true })).hint).toBe(CODEX_INSTALL_HINT);
  });

  it('registerAgentRoutes with codexArgs: codex gets them, claude does not', async () => {
    const dir = await tmp();
    await bin(dir, 'claude');
    await bin(dir, 'codex');
    const { probe } = probeFor({ claude: { output: '2.1.285 (Claude Code)' }, codex: { output: 'codex-cli 0.159.2' } });
    const typed: string[] = [];
    const a = express();
    a.use(express.json());
    a.use(
      '/api/agents',
      registerAgentRoutes(express.Router(), {
        detector: new AgentDetector({ env: { PATH: dir }, probe }),
        platform: 'linux',
        codexArgs: CODEX_HOSTED_SANDBOX_ARGS,
        createSession: async (o) => {
          typed.push(typeof o.initialCommand === 'function' ? o.initialCommand({ kind: 'bash', file: '/bin/bash', args: [], title: 'bash' }) : (o.initialCommand ?? ''));
          return { id: 't1', title: o.title ?? '', kind: 'agent', agent: o.agent, shell: 'bash', cols: o.cols, rows: o.rows, running: true, createdAt: '2026-10-01T00:00:00.000Z' };
        },
      }),
    );
    expect((await request(a).post('/api/agents/launch').send({ agent: 'codex', cols: 80, rows: 24 })).status).toBe(200);
    expect((await request(a).post('/api/agents/launch').send({ agent: 'claude', cols: 80, rows: 24 })).status).toBe(200);
    expect(typed).toEqual([`codex --sandbox danger-full-access ${PROMPT_DQ}`, `claude ${PROMPT_DQ}`]);
  });
});

// ---------------------------------------------------------------------------
// *(OpenCode)* hosted mode (spec §11.6 Hosted mode, §13.4): the sign-in hint while no model is set up
// ---------------------------------------------------------------------------

describe('(OpenCode) hosted mode — the sign-in hint and the held-back prompt', () => {
  it('agentLauncher({ loginHints, projectRoot }): the OpenCode card says how to sign in (after the no-config hint); the launch line has no prompt and no sandbox flag', async () => {
    const w = await openCodeWorld({ config: false });
    const detector = new AgentDetector({ env: w.env, probe: ocProbe({ output: '1.18.34' }), projectRoot: w.project, loginHints: true });
    const typed: string[] = [];
    const router = express.Router();
    const plugin = agentLauncher({ detector, platform: 'linux', codexArgs: CODEX_HOSTED_SANDBOX_ARGS });
    plugin(router, {
      token: 't',
      manager: {
        createSession: (o: CreateSessionOptions) => {
          typed.push(typeof o.initialCommand === 'function' ? o.initialCommand({ kind: 'bash', file: '/bin/bash', args: [], title: 'bash' }) : (o.initialCommand ?? ''));
          return { id: 't1', title: o.title ?? '', kind: 'agent', agent: o.agent, shell: 'bash', cols: o.cols, rows: o.rows, running: true, createdAt: '2026-10-03T00:00:00.000Z' };
        },
      } as never,
    });
    const a = express();
    a.use(express.json());
    a.use('/api/agents', router);
    const agents = (await request(a).get('/api/agents/available')).body.agents as AgentCliInfo[];
    expect(agents[2]).toEqual({ id: 'opencode', found: true, path: w.exe, version: '1.18.34', firstPrompt: false, hint: OPENCODE_NO_CONFIG_HINT, modelHint: OPENCODE_SIGN_IN_HINT });
    expect((await request(a).post('/api/agents/launch').send({ agent: 'opencode', cols: 80, rows: 24 })).status).toBe(200);
    expect(typed).toEqual(['opencode']);
  });

  describe('server.ts in hosted mode (real server)', () => {
    let restoreGuard: () => void = () => undefined;
    const saved: Record<string, string | undefined> = {};
    const KEYS = ['HALUGRAPH_AGENT_PATH', 'HALUGRAPH_HOME', 'HOME', 'USERPROFILE', 'HALUGRAPH_PLAYWRIGHT_VERSION'];
    let s: RunningServer | undefined;
    let base: string;
    let root: string;

    beforeAll(async () => {
      for (const k of KEYS) saved[k] = process.env[k];
      restoreGuard = applyOpenCodeGuard();
      base = await tmp('hlg-agents-hosted-');
      const fakes = path.join(base, 'fake agents ✨');
      await fakeAgentCli(fakes, 'opencode', '1.18.34');
      process.env.HALUGRAPH_AGENT_PATH = fakes;
      process.env.HALUGRAPH_HOME = path.join(base, 'hlghome');
      process.env.HOME = base;
      if (WIN) process.env.USERPROFILE = base;
      delete process.env.HALUGRAPH_PLAYWRIGHT_VERSION;
      const cfg = path.join(base, 'gitconfig');
      await fsp.writeFile(cfg, '');
      const env = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: base, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
      root = path.join(base, 'proj ✨');
      const HOSTED = {
        publicUrl: 'https://halugraph.example/ada/my-synth/',
        basePath: '/ada/my-synth',
        storageScope: '12.p7',
        login: 'ada',
        project: 'my-synth',
        dashboardUrl: 'https://halugraph.example/ada/',
        signInUrl: 'https://halugraph.example/_/auth/login?return=%2Fada%2Fmy-synth%2F',
        version: HALUGRAPH_VERSION,
      };
      s = await startServer({ root, port: 0, uiDir: null, git: { env }, hosted: { info: HOSTED, previewBaseUrl: 'https://abcdefghijklmnop.hlgpv.example/preview/', codexSandbox: 'none' } });
    }, 60_000);

    afterAll(async () => {
      await s?.close();
      for (const k of KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      restoreGuard();
    });

    const available = async () => {
      const res = await fetch(new URL('api/agents/available?refresh=1', s!.url), { headers: { [TERMINAL_TOKEN_HEADER]: s!.terminalToken } });
      return ((await res.json()) as { agents: AgentCliInfo[] }).agents;
    };

    it('no model → the sign-in hint and firstPrompt false; the project root is known (no-config hint once opencode.json is gone); signed in → neither', async () => {
      const first = (await available())[2];
      expect(first).toMatchObject({ id: 'opencode', found: true, version: '1.18.34', firstPrompt: false, modelHint: OPENCODE_SIGN_IN_HINT });
      expect(first.hint).toBeUndefined();
      // (halugraph AI) a hosted server started without `ai`: no capability
      expect(first.halugraphAi).toBeUndefined();
      const config = path.join(root, 'opencode.json');
      const content = await fsp.readFile(config);
      await fsp.rm(config);
      const noConfig = (await available())[2];
      expect(noConfig).toMatchObject({ hint: OPENCODE_NO_CONFIG_HINT, modelHint: OPENCODE_SIGN_IN_HINT });
      await fsp.writeFile(config, content);
      const dataDir = path.join(base, '.local', 'share', 'opencode');
      await fsp.mkdir(dataDir, { recursive: true });
      await fsp.writeFile(path.join(dataDir, 'auth.json'), '{"openai":{"type":"oauth"}}');
      const signedIn = (await available())[2];
      expect(signedIn.hint).toBeUndefined();
      expect(signedIn.modelHint).toBeUndefined();
      expect(signedIn.firstPrompt).toBeUndefined();
    });
  });
});

describe('(M7, zip) imported agent files — the hosted seam (spec §11.6, §13.15 Agent files)', () => {
  const INFO = { changed: ['.claude/settings.json', 'tools/cmd/x'], count: 3, source: 'upload' as const };

  async function seamApp(o: { agentFiles?: () => Promise<unknown>; dismissAgentFiles?: () => Promise<void>; now?: () => number }) {
    const dir = await tmp();
    const { probe } = probeFor({});
    const detector = new AgentDetector({ env: { PATH: dir }, probe });
    const a = express();
    a.use(express.json());
    a.use(
      '/api/agents',
      registerAgentRoutes(express.Router(), {
        detector,
        platform: 'linux',
        createSession: async () => {
          throw new Error('no session in this test');
        },
        agentFiles: o.agentFiles as (() => Promise<AgentFilesInfo | null>) | undefined,
        dismissAgentFiles: o.dismissAgentFiles,
        now: o.now,
      }),
    );
    a.use((_req, res) => void res.status(404).json({ error: 'unknown API route' }));
    a.use(((err, _req, res, _next) => {
      if (isStoreError(err)) res.status(err.status).json(err.hint ? { error: err.message, hint: err.hint } : { error: err.message });
      else res.status(500).json({ error: String(err) });
    }) as express.ErrorRequestHandler);
    return a;
  }

  it('GET /available carries agentFiles while the function answers one; read at most once per ~10 s, again on ?refresh=1', async () => {
    let calls = 0;
    const answer: unknown = INFO;
    let t = 0;
    const a = await seamApp({ agentFiles: async () => (calls++, answer), now: () => t });
    expect((await request(a).get('/api/agents/available')).body.agentFiles).toEqual(INFO);
    expect(calls).toBe(1);
    t = 9_000;
    expect((await request(a).get('/api/agents/available')).body.agentFiles).toEqual(INFO);
    expect(calls).toBe(1);
    t = 10_001;
    expect((await request(a).get('/api/agents/available')).body.agentFiles).toEqual(INFO);
    expect(calls).toBe(2);
    void answer;
  });

  it('the cache: within 10 s the old answer, past it or with ?refresh=1 a new read; null → no field', async () => {
    let calls = 0;
    let answer: AgentFilesInfo | null = INFO;
    let t = 0;
    const a = await seamApp({ agentFiles: async () => (calls++, answer), now: () => t });
    expect((await request(a).get('/api/agents/available')).body.agentFiles).toEqual(INFO);
    answer = null;
    t = 5_000;
    expect((await request(a).get('/api/agents/available')).body.agentFiles).toEqual(INFO);
    expect(calls).toBe(1);
    expect((await request(a).get('/api/agents/available?refresh=1')).body).not.toHaveProperty('agentFiles');
    expect(calls).toBe(2);
    answer = INFO;
    t = 14_000;
    expect((await request(a).get('/api/agents/available')).body).not.toHaveProperty('agentFiles');
    t = 16_000;
    expect((await request(a).get('/api/agents/available')).body.agentFiles).toEqual(INFO);
    expect(calls).toBe(3);
  });

  it('a function that throws gives the unknown variant (never silence); a malformed answer is shape-checked', async () => {
    const a = await seamApp({
      agentFiles: async () => {
        throw new Error('EIO');
      },
    });
    expect((await request(a).get('/api/agents/available')).body.agentFiles).toEqual({ changed: [], count: 0, unknown: true });
    const b = await seamApp({ agentFiles: async () => ({ changed: 'x', count: 1 }) });
    expect((await request(b).get('/api/agents/available')).body.agentFiles).toEqual({ changed: [], count: 0, unknown: true });
    const c = await seamApp({ agentFiles: async () => ({ changed: Array.from({ length: 30 }, (_, i) => `p${i}`), count: 30, source: 'github', extra: 1 }) });
    const got = (await request(c).get('/api/agents/available')).body.agentFiles as AgentFilesInfo;
    expect(got.changed).toHaveLength(20);
    expect(got).toMatchObject({ count: 30, source: 'github' });
    expect(got).not.toHaveProperty('extra');
  });

  it('POST /agent-files/dismiss calls dismissAgentFiles, answers {ok: true}; the next look has no field; JSON object bodies only', async () => {
    let record: AgentFilesInfo | null = INFO;
    let dismissed = 0;
    const a = await seamApp({ agentFiles: async () => record, dismissAgentFiles: async () => void (dismissed++, (record = null)) });
    expect((await request(a).get('/api/agents/available')).body.agentFiles).toEqual(INFO);
    const res = await request(a).post('/api/agents/agent-files/dismiss').send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(dismissed).toBe(1);
    expect((await request(a).get('/api/agents/available')).body).not.toHaveProperty('agentFiles');
    expect((await request(a).get('/api/agents/available?refresh=1')).body).not.toHaveProperty('agentFiles');
    expect((await request(a).post('/api/agents/agent-files/dismiss').set('content-type', 'application/json').send('[1]')).status).toBe(400);
    expect(dismissed).toBe(1);
  });

  it('without the functions (local mode): no agentFiles key and no dismiss route (404)', async () => {
    const a = await seamApp({});
    const body = (await request(a).get('/api/agents/available')).body as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(['agents']);
    expect((await request(a).post('/api/agents/agent-files/dismiss').send({})).status).toBe(404);
    // a dismiss without a reader: the route exists only with dismissAgentFiles
    const b = await seamApp({ agentFiles: async () => INFO });
    expect((await request(b).post('/api/agents/agent-files/dismiss').send({})).status).toBe(404);
  });

  describe('server.ts in hosted mode (real server): HostedStartOptions.agentFiles / dismissAgentFiles, the launcher guard', () => {
    let s: RunningServer | undefined;
    let root: string;
    const seen: string[] = [];
    let record: AgentFilesInfo | null = INFO;
    const saved: Record<string, string | undefined> = {};
    const KEYS = ['HALUGRAPH_AGENT_PATH', 'HALUGRAPH_HOME', 'HOME'];

    beforeAll(async () => {
      for (const k of KEYS) saved[k] = process.env[k];
      const base = await tmp('hlg-agents-files-');
      process.env.HALUGRAPH_AGENT_PATH = path.join(base, 'no agents');
      process.env.HALUGRAPH_HOME = path.join(base, 'hlghome');
      process.env.HOME = base;
      const cfg = path.join(base, 'gitconfig');
      await fsp.writeFile(cfg, '');
      const env = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: base, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
      root = path.join(base, 'proj ✨');
      const HOSTED = {
        publicUrl: 'https://halugraph.example/ada/my-synth/',
        basePath: '/ada/my-synth',
        storageScope: '12.p7',
        login: 'ada',
        project: 'my-synth',
        dashboardUrl: 'https://halugraph.example/ada/',
        signInUrl: 'https://halugraph.example/_/auth/login?return=%2Fada%2Fmy-synth%2F',
        version: HALUGRAPH_VERSION,
      };
      s = await startServer({
        root,
        port: 0,
        uiDir: null,
        git: { env },
        hosted: {
          info: HOSTED,
          previewBaseUrl: 'https://abcdefghijklmnop.hlgpv.example/preview/',
          codexSandbox: 'none',
          agentFiles: async (r) => (seen.push(`read ${r}`), record),
          dismissAgentFiles: async (r) => void (seen.push(`dismiss ${r}`), (record = null)),
        },
      });
    }, 60_000);
    afterAll(async () => {
      await s?.close();
      for (const k of KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });

    it('the field while the record exists, the functions bound to the project root; the dismiss behind the token; then no field', async () => {
      const get = async () => (await (await fetch(new URL('api/agents/available?refresh=1', s!.url), { headers: { [TERMINAL_TOKEN_HEADER]: s!.terminalToken } })).json()) as Record<string, unknown>;
      expect((await get()).agentFiles).toEqual(INFO);
      expect(seen.at(-1)).toBe(`read ${s!.root}`);
      const noToken = await fetch(new URL('api/agents/agent-files/dismiss', s!.url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(noToken.status).toBe(403);
      expect(record).toEqual(INFO);
      const ok = await fetch(new URL('api/agents/agent-files/dismiss', s!.url), { method: 'POST', headers: { 'content-type': 'application/json', [TERMINAL_TOKEN_HEADER]: s!.terminalToken }, body: '{}' });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ ok: true });
      expect(seen.at(-1)).toBe(`dismiss ${s!.root}`);
      expect(await get()).not.toHaveProperty('agentFiles');
    });
  });
});

// ---------------------------------------------------------------------------
// *(halugraph AI, spec §11.6, §13.17 The launcher)* OpenCode with halugraph AI: the capability, the line, the
// refusals; the server's model check and environment untouched
// ---------------------------------------------------------------------------

/** The workspace's files as the supervisor writes them (spec §13.17 The workspace's side), in the default folder. */
const AI_DEPS: HalugraphAiDeps = { model: 'gemini-3.8-flash', opencodeConfig: '/tmp/halugraph-ai/opencode.json', launcher: '/tmp/halugraph-ai/opencode' };
/**
 * OPENCODE_CONFIG / OPENCODE_CONFIG_CONTENT as this test process started — before any launch of this file: a launch
 * that leaked them into the server's own environment would otherwise hide in a snapshot taken after it.
 */
const OPENCODE_ENV_AT_LOAD = { config: process.env.OPENCODE_CONFIG, content: process.env.OPENCODE_CONFIG_CONTENT };
const AI_FILES = [AI_DEPS.opencodeConfig, AI_DEPS.launcher];
const AI_LINE = `/tmp/halugraph-ai/opencode --prompt ${PROMPT_DQ}`;

/**
 * The workspace's launcher script as the supervisor writes it (src/cloud/workspace/aiOpencode.ts): exports the
 * config and the content that beats the project's config, then execs `opencode` with the model. It takes POSIX paths only
 * (a Windows host never runs it: the launch is refused there first).
 */
function aiLauncherScript(configPath: string, model: string): string {
  return WIN ? '#!/bin/sh\nexit 1\n' : aiOpencodeLauncher({ configPath, model, baseUrl: 'http://127.0.0.1:7078/v1beta', keyFile: path.posix.join(path.posix.dirname(configPath), 'ai.key') });
}

describe('(halugraph AI) the capability on the OpenCode entry', () => {
  it('both files regular (lstat) → halugraphAi {model}; either missing, a folder or a symlink → absent; no deps → absent; never on other CLIs', async () => {
    const dir = await tmp('hlg ai ✨ ');
    const aiDir = path.join(dir, 'halugraph-ai');
    const deps: HalugraphAiDeps = { model: 'gemini-3.8-flash', opencodeConfig: path.join(aiDir, 'opencode.json'), launcher: path.join(aiDir, 'opencode') };
    await file(deps.opencodeConfig, '{}\n', 0o600);
    await file(deps.launcher, aiLauncherScript(deps.opencodeConfig, deps.model), 0o700);
    await bin(dir, 'opencode');
    await bin(dir, 'claude');
    await bin(dir, 'codex');
    const { probe } = probeFor({ opencode: { output: '1.18.34' }, claude: { output: '2.1.285 (Claude Code)' }, codex: { output: 'codex-cli 0.159.2' } });
    const env = { PATH: dir, HOME: dir };
    expect(halugraphAiFilesReady(deps)).toBe(true);
    const oc = await detectAgent('opencode', { env, probe, loginHints: true, halugraphAi: deps });
    expect(oc.halugraphAi).toEqual({ model: 'gemini-3.8-flash' });
    expect(Object.keys(oc.halugraphAi!)).toEqual(['model']); // never the paths
    for (const other of ['claude', 'codex'] as const) expect((await detectAgent(other, { env, probe, loginHints: true, halugraphAi: deps })).halugraphAi).toBeUndefined();
    expect((await detectAgent('opencode', { env, probe, loginHints: true })).halugraphAi).toBeUndefined();
    // the config gone → absent
    await fsp.rename(deps.opencodeConfig, `${deps.opencodeConfig}.away`);
    expect(halugraphAiFilesReady(deps)).toBe(false);
    expect((await detectAgent('opencode', { env, probe, halugraphAi: deps })).halugraphAi).toBeUndefined();
    // a folder of that name → absent
    await fsp.mkdir(deps.opencodeConfig);
    expect(halugraphAiFilesReady(deps)).toBe(false);
    await fsp.rmdir(deps.opencodeConfig);
    await fsp.rename(`${deps.opencodeConfig}.away`, deps.opencodeConfig);
    expect(halugraphAiFilesReady(deps)).toBe(true);
    if (!WIN) {
      // (POSIX: symlinks without privileges) a symlink to a real file → absent: lstat, never followed
      const real = path.join(dir, 'real launcher');
      await fsp.rename(deps.launcher, real);
      await fsp.symlink(real, deps.launcher);
      expect(fs.statSync(deps.launcher).isFile()).toBe(true);
      expect(halugraphAiFilesReady(deps)).toBe(false);
      expect((await detectAgent('opencode', { env, probe, halugraphAi: deps })).halugraphAi).toBeUndefined();
    }
  });

  it('only on a found, current OpenCode: missing, outdated (0.x) or broken → no capability', async () => {
    const files = new Set(AI_FILES);
    const isRegularFile = (p: string) => files.has(p);
    const dir = await tmp();
    expect((await detectAgent('opencode', { env: { PATH: dir }, halugraphAi: AI_DEPS, isRegularFile })).halugraphAi).toBeUndefined();
    await bin(dir, 'opencode');
    expect((await detectAgent('opencode', { env: { PATH: dir }, probe: ocProbe({ output: '0.0.55' }), halugraphAi: AI_DEPS, isRegularFile })).halugraphAi).toBeUndefined();
    expect((await detectAgent('opencode', { env: { PATH: dir }, probe: ocProbe({ output: PLACEHOLDER_TEXT, code: 1 }), halugraphAi: AI_DEPS, isRegularFile })).halugraphAi).toBeUndefined();
    expect((await detectAgent('opencode', { env: { PATH: dir }, probe: ocProbe({ output: '1.18.34' }), halugraphAi: AI_DEPS, isRegularFile })).halugraphAi).toEqual({ model: 'gemini-3.8-flash' });
    // a version that could not be read still counts as current
    expect((await detectAgent('opencode', { env: { PATH: dir }, probe: ocProbe({ timedOut: true, code: null }), halugraphAi: AI_DEPS, isRegularFile })).halugraphAi).toEqual({ model: 'gemini-3.8-flash' });
  });

  it('GET /available: on the OpenCode entry with the detection (its cache; ?refresh=1 looks again); the model hint stays (the card hides it)', async () => {
    const { app: a, calls } = await app({ halugraphAi: AI_DEPS, hosted: true, loginHints: true, files: AI_FILES });
    let agents = (await request(a).get('/api/agents/available')).body.agents as AgentCliInfo[];
    expect(agents.map((x) => x.halugraphAi)).toEqual([undefined, undefined, { model: 'gemini-3.8-flash' }]);
    expect(agents[2]).toMatchObject({ firstPrompt: false, modelHint: OPENCODE_SIGN_IN_HINT });
    await request(a).get('/api/agents/available');
    expect(calls).toHaveLength(3); // cached with the detection
    await request(a).get('/api/agents/available?refresh=1');
    expect(calls).toHaveLength(6);
    const none = await app({ halugraphAi: AI_DEPS, hosted: true, loginHints: true, files: [] });
    agents = (await request(none.app).get('/api/agents/available')).body.agents as AgentCliInfo[];
    expect(agents[2].halugraphAi).toBeUndefined();
    const local = await app({});
    expect(((await request(local.app).get('/api/agents/available')).body.agents as AgentCliInfo[])[2].halugraphAi).toBeUndefined();
  });
});

describe('(halugraph AI) parseLaunchRequest: ai', () => {
  it("ai: 'halugraph' only with OpenCode; another agent or another value → 400; absent stays absent", () => {
    expect(parseLaunchRequest({ agent: 'opencode', ai: 'halugraph', cols: 80, rows: 24 })).toEqual({ agent: 'opencode', ai: 'halugraph', cols: 80, rows: 24 });
    const plain = parseLaunchRequest({ agent: 'opencode', cols: 80, rows: 24 });
    expect(plain).toEqual({ agent: 'opencode', cols: 80, rows: 24 });
    expect('ai' in plain).toBe(false);
    for (const agent of ['claude', 'codex'] as const) {
      try {
        parseLaunchRequest({ agent, ai: 'halugraph', cols: 80, rows: 24 });
        expect.unreachable(agent);
      } catch (err) {
        expect(err).toBeInstanceOf(StoreError);
        expect((err as StoreError).status).toBe(400);
        expect((err as StoreError).message).toBe('"ai" is for OpenCode only');
      }
    }
    for (const ai of ['other', 'Halugraph', 'halugraph ', '', null, true, 1, {}, ['halugraph']]) {
      try {
        parseLaunchRequest({ agent: 'opencode', ai, cols: 80, rows: 24 });
        expect.unreachable(JSON.stringify(ai));
      } catch (err) {
        expect((err as StoreError).status, JSON.stringify(ai)).toBe(400);
        expect((err as StoreError).message).toBe('"ai" must be "halugraph" (or left out)');
      }
    }
  });
});

describe('(halugraph AI) the line', () => {
  it('POSIX shells: `<launcher> --prompt "<prompt>"` — the launcher quoted like any argument; any other shell → null', () => {
    for (const shell of ['bash', 'zsh', 'sh', 'default'] as TerminalShellKind[]) expect(halugraphAiLaunchCommand(shell, AI_DEPS.launcher, 'linux'), shell).toBe(AI_LINE);
    expect(halugraphAiLaunchCommand('default', AI_DEPS.launcher, 'darwin')).toBe(AI_LINE);
    // a space → double quotes (literal there); `$` → single quotes (never expanded)
    expect(halugraphAiLaunchCommand('bash', '/tmp/halugraph ai/opencode', 'linux')).toBe(`"/tmp/halugraph ai/opencode" --prompt ${PROMPT_DQ}`);
    expect(halugraphAiLaunchCommand('bash', '/tmp/$HOME/opencode', 'linux')).toBe(`'/tmp/$HOME/opencode' --prompt ${PROMPT_DQ}`);
    expect(halugraphAiLaunchCommand('bash', "/tmp/it's/opencode", 'linux')).toBe(`"/tmp/it's/opencode" --prompt ${PROMPT_DQ}`);
    // hosted terminals are bash: PowerShell, cmd and Git Bash (a Windows server) are refused
    for (const shell of ['powershell', 'pwsh', 'cmd', 'gitbash'] as TerminalShellKind[]) expect(halugraphAiLaunchCommand(shell, AI_DEPS.launcher, 'linux'), shell).toBeNull();
    expect(halugraphAiLaunchCommand('default', AI_DEPS.launcher, 'win32')).toBeNull();
  });

  it.skipIf(WIN)('(POSIX: the launcher is a sh script; Windows refuses the line above) a real sh runs the launcher with exactly two arguments, from a folder with a space and `$`', async () => {
    const dir = path.join(await tmp(), 'ai $dir ✨');
    const launcher = await file(path.join(dir, 'opencode'), '#!/bin/sh\nprintf \'argc=%s [%s] [%s]\\n\' "$#" "$1" "$2"\n');
    const line = halugraphAiLaunchCommand('sh', launcher, 'linux')!;
    const out = spawnSync('/bin/sh', ['-c', line], { encoding: 'utf8' });
    expect(out.stdout).toBe(`argc=2 [--prompt] [${AGENT_PROMPT}]\n`);
  });
});

describe('(halugraph AI) POST /api/agents/launch {agent: "opencode", ai: "halugraph"}', () => {
  it('without the capability → 409: hosted says to restart the workspace, local that it exists on halugraph.com only; nothing is started', async () => {
    const body = { agent: 'opencode', ai: 'halugraph', cols: 80, rows: 24 };
    const local = await app({});
    const r1 = await request(local.app).post('/api/agents/launch').send(body);
    expect(r1.status).toBe(409);
    expect(r1.body).toEqual(HALUGRAPH_AI_LOCAL_REFUSAL);
    expect(`${r1.body.error}.`).toBe('halugraph AI exists on halugraph.com only.');
    const hostedNoDeps = await app({ hosted: true, loginHints: true });
    const r2 = await request(hostedNoDeps.app).post('/api/agents/launch').send(body);
    expect(r2.status).toBe(409);
    expect(r2.body).toEqual(HALUGRAPH_AI_RESTART_REFUSAL);
    expect(`${r2.body.error}. ${r2.body.hint}`).toBe('halugraph AI is not available in this workspace yet. Restart the workspace (File → Restart workspace…) to get it.');
    // the files gone (an older supervisor, or removed): the same
    const hostedNoFiles = await app({ hosted: true, loginHints: true, halugraphAi: AI_DEPS, files: [AI_DEPS.launcher] });
    const r3 = await request(hostedNoFiles.app).post('/api/agents/launch').send(body);
    expect(r3.status).toBe(409);
    expect(r3.body).toEqual(HALUGRAPH_AI_RESTART_REFUSAL);
    expect([...local.sessions, ...hostedNoDeps.sessions, ...hostedNoFiles.sessions]).toEqual([]);
  });

  it('with it: the launcher line with the first prompt (the model check is not asked), titled "OpenCode · halugraph AI", the terminal and the answer carry ai', async () => {
    const w = await app({ hosted: true, loginHints: true, halugraphAi: AI_DEPS, files: AI_FILES, defaultShell: 'bash' });
    const spy = vi.spyOn(w.detector, 'modelSetUp');
    expect(w.detector.modelSetUp()).toBe(false); // no model of the artist's own in this world
    spy.mockClear();
    const res = await request(w.app).post('/api/agents/launch').send({ agent: 'opencode', ai: 'halugraph', cols: 90, rows: 25 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(spy).not.toHaveBeenCalled();
    expect(w.sessions).toHaveLength(1);
    expect(w.sessions[0].opts).toMatchObject({ kind: 'agent', agent: 'opencode', title: HALUGRAPH_AI_TERMINAL_TITLE, ai: 'halugraph', cols: 90, rows: 25 });
    expect(HALUGRAPH_AI_TERMINAL_TITLE).toBe('OpenCode · halugraph AI');
    expect(w.sessions[0].typed).toBe(AI_LINE);
    expect(res.body.ai).toBe('halugraph');
    expect(res.body).not.toHaveProperty('firstPrompt');
    expect(res.body.terminal).toMatchObject({ agent: 'opencode', ai: 'halugraph', title: 'OpenCode · halugraph AI' });
    // the same server's own-AI launch is unchanged: plain `opencode` (no model), no ai
    const own = await request(w.app).post('/api/agents/launch').send({ agent: 'opencode', cols: 80, rows: 24 });
    expect(own.status).toBe(200);
    expect(w.sessions[1].typed).toBe('opencode');
    expect(w.sessions[1].opts.ai).toBeUndefined();
    expect(w.sessions[1].opts.title).toBe('OpenCode');
    expect(own.body).toEqual({ terminal: expect.objectContaining({ agent: 'opencode' }), firstPrompt: false });
  });

  it('a missing or outdated OpenCode is refused as for any launch (409 with its hint)', async () => {
    const missing = await app({ opencode: 'missing', hosted: true, halugraphAi: AI_DEPS, files: AI_FILES, defaultShell: 'bash' });
    const r1 = await request(missing.app).post('/api/agents/launch').send({ agent: 'opencode', ai: 'halugraph', cols: 80, rows: 24 });
    expect(r1.status).toBe(409);
    expect(r1.body.hint).toBe(OPENCODE_INSTALL_HINT);
    const old = await app({ opencode: { output: '0.0.55' }, hosted: true, halugraphAi: AI_DEPS, files: AI_FILES, defaultShell: 'bash' });
    const r2 = await request(old.app).post('/api/agents/launch').send({ agent: 'opencode', ai: 'halugraph', cols: 80, rows: 24 });
    expect(r2.status).toBe(409);
    expect(r2.body.hint).toBe(OPENCODE_OUTDATED_HINT);
    expect([...missing.sessions, ...old.sessions]).toEqual([]);
  });

  it.each(['powershell', 'pwsh', 'cmd', 'gitbash'] as TerminalShellKind[])('a default shell that is not POSIX (%s) → 409 "halugraph AI starts from a bash terminal"; nothing is started', async (shell) => {
    const w = await app({ hosted: true, halugraphAi: AI_DEPS, files: AI_FILES, defaultShell: shell });
    const res = await request(w.app).post('/api/agents/launch').send({ agent: 'opencode', ai: 'halugraph', cols: 80, rows: 24 });
    expect(res.status).toBe(409);
    expect(res.body).toEqual(HALUGRAPH_AI_SHELL_REFUSAL);
    expect(res.body.error).toBe('halugraph AI starts from a bash terminal');
    expect(w.sessions).toEqual([]);
  });

  it('a session whose shell turns out not to be POSIX types nothing (fail closed)', async () => {
    const w = await app({ hosted: true, halugraphAi: AI_DEPS, files: AI_FILES, shell: 'powershell' });
    expect((await request(w.app).post('/api/agents/launch').send({ agent: 'opencode', ai: 'halugraph', cols: 80, rows: 24 })).status).toBe(200);
    expect(w.sessions[0].typed).toBe('');
  });

  it("the server's environment never gains OPENCODE_CONFIG*, and the model check answers the same after a halugraph AI launch", async () => {
    // never anything but the value at the start or a guard's (applyOpenCodeGuard removes one, sets the other) —
    // whatever ran before in this file
    const unchanged = () => {
      expect([OPENCODE_ENV_AT_LOAD.config, undefined]).toContain(process.env.OPENCODE_CONFIG);
      expect([OPENCODE_ENV_AT_LOAD.content, '{"disabled_providers":["opencode"]}']).toContain(process.env.OPENCODE_CONFIG_CONTENT);
    };
    unchanged();
    const before = Object.keys(process.env).filter((k) => k.startsWith('OPENCODE_CONFIG'));
    const w = await app({ hosted: true, loginHints: true, halugraphAi: AI_DEPS, files: AI_FILES, defaultShell: 'bash' });
    const was = w.detector.modelSetUp();
    expect((await request(w.app).post('/api/agents/launch').send({ agent: 'opencode', ai: 'halugraph', cols: 80, rows: 24 })).status).toBe(200);
    expect(Object.keys(process.env).filter((k) => k.startsWith('OPENCODE_CONFIG'))).toEqual(before);
    unchanged();
    expect(w.detector.modelSetUp()).toBe(was);
    const agents = (await request(w.app).get('/api/agents/available?refresh=1')).body.agents as AgentCliInfo[];
    expect(agents[2]).toMatchObject({ firstPrompt: false, modelHint: OPENCODE_SIGN_IN_HINT });
  });
});

describe('(halugraph AI, spec §13.17) a workspace that offers several models', () => {
  const HELIUM = 'gemini-helium';
  const CARBON = 'gemini-4-carbon';
  const TWO: HalugraphAiDeps = { ...AI_DEPS, model: HELIUM, models: [HELIUM, CARBON] };
  const BODY = { agent: 'opencode', ai: 'halugraph', cols: 80, rows: 24 };
  const CARBON_LINE = `/tmp/halugraph-ai/opencode --halugraph-model=gemini-4-carbon --prompt ${PROMPT_DQ}`;
  const HELIUM_LINE = `/tmp/halugraph-ai/opencode --halugraph-model=gemini-helium --prompt ${PROMPT_DQ}`;
  const world = (over: Parameters<typeof app>[0] = {}) => app({ hosted: true, loginHints: true, halugraphAi: TWO, files: AI_FILES, defaultShell: 'bash', ...over });
  const launch = (a: express.Express, body: object) => request(a).post('/api/agents/launch').send(body);

  it('parseLaunchRequest: aiModel only with ai, and only a Gemini model name', () => {
    expect(parseLaunchRequest({ ...BODY, aiModel: CARBON })).toEqual({ ...BODY, aiModel: CARBON });
    expect('aiModel' in parseLaunchRequest(BODY)).toBe(false);
    const problem = (body: object) => {
      try {
        parseLaunchRequest(body);
      } catch (err) {
        return [(err as StoreError).status, (err as StoreError).message];
      }
      return null;
    };
    for (const agent of ['claude', 'codex', 'opencode']) expect(problem({ agent, aiModel: CARBON, cols: 80, rows: 24 }), agent).toEqual([400, '"aiModel" is for halugraph AI only']);
    for (const aiModel of ['x', '', 'models/gemini-helium', 'gemini-helium ', "gemini-3'x", 'gemini-helium --continue', null, 1, [CARBON]]) {
      expect(problem({ ...BODY, aiModel }), JSON.stringify(aiModel)).toEqual([400, '"aiModel" must be a Gemini model name']);
    }
  });

  it('the line: a model is the first argument of the launcher', () => {
    expect(halugraphAiLaunchCommand('bash', TWO.launcher, 'linux', CARBON)).toBe(CARBON_LINE);
    expect(halugraphAiLaunchCommand('powershell', TWO.launcher, 'linux', CARBON)).toBeNull();
  });

  it('GET /available lists them, the default first', async () => {
    const agents = (await request((await world()).app).get('/api/agents/available')).body.agents as AgentCliInfo[];
    expect(agents.map((a) => a.halugraphAi)).toEqual([undefined, undefined, { model: HELIUM, models: [HELIUM, CARBON] }]);
  });

  it.each([
    ['none asked for: the default, by name', undefined, HELIUM, HELIUM_LINE],
    ['the default asked for', HELIUM, HELIUM, HELIUM_LINE],
    ['the other one', CARBON, CARBON, CARBON_LINE],
  ])('launch, %s', async (_name, aiModel, started, line) => {
    const w = await world();
    const res = await launch(w.app, { ...BODY, ...(aiModel ? { aiModel } : {}) });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(w.sessions.map((s) => [s.typed, s.opts.aiModel])).toEqual([[line, started]]);
    expect(res.body).toMatchObject({ ai: 'halugraph', aiModel: started, terminal: { ai: 'halugraph', aiModel: started, title: HALUGRAPH_AI_TERMINAL_TITLE } });
  });

  it('a model this workspace does not offer → 409 with the way out; nothing is started', async () => {
    const w = await world();
    const res = await launch(w.app, { ...BODY, aiModel: 'gemini-3.8-flash' });
    expect([res.status, res.body]).toEqual([409, { error: 'halugraph AI does not offer gemini-3.8-flash in this workspace', hint: 'Restart the workspace (File → Restart workspace…) to get the current models.' }]);
    expect(w.sessions).toEqual([]);
  });

  it('a workspace without a list has its one model: the same line; another one → 409; no list and no model in the answers', async () => {
    const w = await world({ halugraphAi: AI_DEPS });
    expect((await launch(w.app, { ...BODY, aiModel: CARBON })).status).toBe(409);
    const res = await launch(w.app, BODY);
    expect(res.body).toEqual({ ai: 'halugraph', terminal: expect.not.objectContaining({ aiModel: expect.anything() }) });
    expect((await launch(w.app, { ...BODY, aiModel: AI_DEPS.model })).status).toBe(200);
    expect(w.sessions.map((s) => s.typed)).toEqual([AI_LINE, AI_LINE]);
  });

  it('auto: the model the page names, else the default; one that is not offered does not use up the one start', async () => {
    const deps: AutoStartDeps = { agentSeen: () => false, allowed: async () => true, setAllowed: async () => undefined };
    const w = await world({ autoStart: deps });
    expect((await launch(w.app, { ...BODY, auto: true, aiModel: 'gemini-4-neon' })).status).toBe(409);
    const res = await launch(w.app, { ...BODY, auto: true, aiModel: CARBON });
    expect(res.body.terminal).toMatchObject({ auto: true, aiModel: CARBON });
    expect(w.sessions.map((s) => s.typed)).toEqual([CARBON_LINE]);
    const plain = await world({ autoStart: deps });
    expect((await launch(plain.app, { ...BODY, auto: true })).body.terminal).toMatchObject({ auto: true, aiModel: HELIUM });
    expect(plain.sessions.map((s) => s.typed)).toEqual([HELIUM_LINE]);
  });

  const FLASH = AI_DEPS.model;
  it.each<[string, Pick<HalugraphAiDeps, 'model' | 'models'>, string[] | null, string | undefined, { model?: string } | { refused: string }]>([
    ['one model on both sides', { model: FLASH }, [FLASH], undefined, {}],
    ['one model, files that do not say', { model: FLASH }, null, undefined, {}],
    ['one model, and the site has another single one now: that one starts, as it always did', { model: FLASH }, [HELIUM], undefined, {}],
    ['… but not when the page asked by name', { model: FLASH }, [HELIUM], FLASH, { refused: FLASH }],
    ['one model, and the files have a list with it: never the new default', { model: FLASH }, [HELIUM, CARBON, FLASH], undefined, { model: FLASH }],
    ['one model, and the files have a list without it', { model: FLASH }, [HELIUM, CARBON], undefined, { refused: FLASH }],
    ['a list, and another default in the files', TWO, [CARBON, HELIUM], undefined, { model: HELIUM }],
    ['a list, and the files have one of them only', TWO, [CARBON], CARBON, {}],
    ['… and the other one is asked for', TWO, [CARBON], undefined, { refused: HELIUM }],
    ['a list of one', { model: HELIUM, models: [HELIUM] }, [HELIUM], HELIUM, {}],
    ['a model only the files have', TWO, [HELIUM, CARBON, FLASH], FLASH, { refused: FLASH }],
  ])('halugraphAiStart, %s', (_name, ai, inFiles, asked, want) => expect(halugraphAiStart(ai, inFiles, asked)).toEqual(want));

  it('halugraphAiConfigModels: the ids of opencode.json, null for anything else', () => {
    const config = aiOpencodeConfig({ model: HELIUM, models: [HELIUM, CARBON].map((model) => ({ model, thinking: 'medium' as const })), baseUrl: 'http://127.0.0.1:7078/v1beta', keyFile: '/tmp/halugraph-ai/ai.key', thinking: 'medium', contextTokens: 200_000, maxOutputTokens: 32_000 });
    expect(halugraphAiConfigModels(JSON.stringify(config))).toEqual([HELIUM, CARBON]);
    for (const text of [null, '', 'no json', 'null', '[]', '{}', '{"provider":null}', '{"provider":{"halugraph":{"models":{}}}}', '{"provider":{"halugraph":{"models":["x"]}}}', '{"provider":{"halugraph":{"models":{"gemini 1":{}}}}}']) {
      expect(halugraphAiConfigModels(text), String(text)).toBeNull();
    }
  });

  // the files are POSIX only (a Windows host refuses the launch before it)
  it.skipIf(WIN)("another project's start wrote the shared files again with another default: what runs is what the answer names, or nothing", async () => {
    const dir = await tmp();
    const deps = (model: string, models?: string[]): HalugraphAiDeps => ({ model, ...(models ? { models } : {}), opencodeConfig: path.join(dir, 'ai', 'opencode.json'), launcher: path.join(dir, 'ai', 'opencode') });
    const write = async (...models: string[]) => {
      const o = { model: models[0], models: models.map((model) => ({ model, thinking: 'medium' as const })), baseUrl: 'http://127.0.0.1:7078/v1beta', keyFile: path.join(dir, 'ai', 'ai.key') };
      const { opencodeConfig, launcher } = deps(models[0]);
      await file(opencodeConfig, JSON.stringify(aiOpencodeConfig({ ...o, thinking: 'medium', contextTokens: 200_000, maxOutputTokens: 32_000 })), 0o600);
      await file(launcher, aiOpencodeLauncher({ ...o, configPath: opencodeConfig }), 0o700);
    };
    await file(path.join(dir, 'bin', 'opencode'), '#!/bin/sh\necho "$@"\n', 0o755);
    const runs = (line: string) => spawnSync('/bin/sh', ['-c', line], { encoding: 'utf8', env: { PATH: `${path.join(dir, 'bin')}:/usr/bin:/bin` } }).stdout.trim();
    const server = (d: HalugraphAiDeps) => world({ halugraphAi: d, files: [d.opencodeConfig, d.launcher] });

    const two = await server(deps(HELIUM, [HELIUM, CARBON]));
    const one = await server(deps(FLASH));
    await write(FLASH);
    expect((await launch(one.app, BODY)).status).toBe(200);
    expect(one.sessions[0].typed).not.toContain('--halugraph-model');
    await write(CARBON, HELIUM, FLASH);
    const res = await launch(two.app, { ...BODY, aiModel: HELIUM });
    expect(res.body.aiModel).toBe(HELIUM);
    expect((await launch(one.app, BODY)).status).toBe(200);
    expect([two.sessions[0].typed, one.sessions[1].typed].map(runs)).toEqual([HELIUM, FLASH].map((m) => `--model halugraph/${m} --prompt ${AGENT_PROMPT}`));
    await write(CARBON, HELIUM);
    const gone = await launch(one.app, BODY);
    expect([gone.status, gone.body]).toEqual([409, halugraphAiModelRefusal(FLASH)]);
    expect(one.sessions).toHaveLength(2);
  });
});

describe('(the local model, spec §13.17) a workspace that offers it too', () => {
  const GEMINI = AI_DEPS.model;
  const LOCAL = 'local-test-35b';
  const local = { model: LOCAL, name: 'Test 35B' };
  const BODY = { agent: 'opencode', ai: 'halugraph', cols: 80, rows: 24 };
  const launch = (a: express.Express, body: object) => request(a).post('/api/agents/launch').send({ ...BODY, ...body });
  /** A project server that knows `known`, with a workspace whose files offer `inFiles`. */
  async function world(o: { known?: Partial<HalugraphAiDeps>; inFiles?: string[]; over?: Parameters<typeof app>[0] } = {}) {
    const dir = await tmp();
    const deps: HalugraphAiDeps = { model: GEMINI, local, opencodeConfig: path.join(dir, 'opencode.json'), launcher: '/tmp/halugraph-ai/opencode', ...o.known };
    const ids = o.inFiles ?? [GEMINI, LOCAL];
    const models = (of: (id: string) => boolean) => ({ models: Object.fromEntries(ids.filter(of).map((id) => [id, {}])) });
    await file(deps.opencodeConfig, JSON.stringify({ provider: { halugraph: models((id) => !id.startsWith('local-')), 'halugraph-local': models((id) => id.startsWith('local-')) } }), 0o600);
    return app({ hosted: true, loginHints: true, halugraphAi: deps, files: [deps.opencodeConfig, deps.launcher], defaultShell: 'bash', ...o.over });
  }

  it('GET /available names it apart from the Gemini models', async () => {
    const agents = (await request((await world()).app).get('/api/agents/available')).body.agents as AgentCliInfo[];
    expect(agents.map((a) => a.halugraphAi)).toEqual([undefined, undefined, { model: GEMINI, local }]);
  });

  it('GET /available leaves it out while the files have it no more, or another one', async () => {
    for (const inFiles of [[GEMINI], [GEMINI, 'local-other']]) {
      const agents = (await request((await world({ inFiles })).app).get('/api/agents/available')).body.agents as AgentCliInfo[];
      expect(agents.at(-1)!.halugraphAi, inFiles.join()).toEqual({ model: GEMINI });
    }
  });

  it('a malformed name: the 400 speaks of the local model only where there is one', async () => {
    const said = async (known: Partial<HalugraphAiDeps>) => (await launch((await world({ known })).app, { aiModel: 'x y' })).body;
    expect(await said({})).toMatchObject({ error: '"aiModel" must be the name of a Gemini model or of the local one', hint: expect.stringContaining('"local"') });
    const before = await said({ local: undefined });
    expect(before.error).toBe('"aiModel" must be a Gemini model name');
    expect(before.hint).not.toContain('local');
  });

  it('a single Gemini model and the local one asked for: the local one, by name, in the line, the terminal and the answer', async () => {
    const w = await world();
    const res = await launch(w.app, { aiModel: LOCAL });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(w.sessions.map((s) => s.typed)).toEqual([`/tmp/halugraph-ai/opencode --halugraph-model=${LOCAL} --prompt ${PROMPT_DQ}`]);
    expect(res.body).toMatchObject({ aiModel: LOCAL, terminal: { ai: 'halugraph', aiModel: LOCAL, title: 'OpenCode · halugraph AI, Test 35B' } });
  });

  it.each<[string, Parameters<typeof world>[0], string, string]>([
    ['this server does not know it', { known: { local: undefined } }, LOCAL, LOCAL],
    ['the files no longer have it', { inFiles: [GEMINI] }, LOCAL, 'Test 35B'],
    ['the site has another one now', { inFiles: [GEMINI, 'local-other'] }, LOCAL, 'Test 35B'],
    ['one nobody offers', {}, 'local-other', 'local-other'],
  ])('%s → 409 and nothing starts: never Gemini in its place', async (_name, o, aiModel, said) => {
    const w = await world(o);
    const res = await launch(w.app, { aiModel });
    expect([res.status, res.body]).toEqual([409, halugraphAiModelRefusal(said)]);
    expect(w.sessions).toEqual([]);
  });

  it('no model named, or a Gemini one: never the local one', async () => {
    for (const inFiles of [[GEMINI, LOCAL], [LOCAL]]) {
      const w = await world({ inFiles });
      expect((await launch(w.app, {})).body.terminal).not.toHaveProperty('aiModel');
      expect((await launch(w.app, { aiModel: GEMINI })).status).toBe(200);
      for (const s of w.sessions) expect(s.typed).toBe(AI_LINE);
    }
    expect(halugraphAiStart({ model: GEMINI, local }, null, LOCAL)).toEqual({ refused: LOCAL });
  });

  it('it never starts by itself and leaves the one start untaken; started by hand it keeps Gemini from starting by itself later, Gemini by hand allows it again', async () => {
    const kept: boolean[] = [];
    const w = await world({ over: { autoStart: { agentSeen: () => false, allowed: async () => true, setAllowed: async (v) => void kept.push(v) } } });
    expect((await launch(w.app, { auto: true, aiModel: LOCAL })).status).toBe(409);
    expect(w.sessions).toEqual([]);
    expect((await launch(w.app, { auto: true })).status).toBe(200);
    expect(kept).toEqual([]);
    expect((await launch(w.app, { aiModel: LOCAL })).status).toBe(200);
    expect((await launch(w.app, {})).status).toBe(200);
    expect(kept).toEqual([false, true]);
  });

  it('halugraphAiConfigLocal: the one id of its provider, null for anything else', () => {
    const text = (models: object) => JSON.stringify({ provider: { 'halugraph-local': { models } } });
    expect(halugraphAiConfigLocal(text({ [LOCAL]: {} }))).toBe(LOCAL);
    for (const t of [null, '', 'null', '{}', text({}), text({ [GEMINI]: {} }), text({ [LOCAL]: {}, 'local-b': {} })]) expect(halugraphAiConfigLocal(t), String(t)).toBeNull();
  });
});

describe('(auto start, spec §13.17) halugraph AI by itself: at most once in a run, decided here', () => {
  const SIZE = { cols: 80, rows: 24 };
  const AUTO = { agent: 'opencode', ai: 'halugraph', auto: true, ...SIZE };
  /** The clone's choice and the agent as the server knows them. */
  function world(over: { seen?: boolean; allowed?: boolean | 'fails' } = {}) {
    const state = { seen: false, allowed: true as boolean | 'fails', started: 0, ...over };
    const deps: AutoStartDeps = {
      agentSeen: () => state.seen,
      allowed: async () => {
        if (state.allowed === 'fails') throw new Error('git is gone');
        return state.allowed;
      },
      setAllowed: async (v) => {
        if (state.allowed === 'fails') throw new Error('git is gone');
        state.allowed = v;
      },
      started: () => void state.started++,
    };
    return { state, deps };
  }
  const hosted = (deps: AutoStartDeps | undefined, over: Parameters<typeof app>[0] = {}) =>
    app({ hosted: true, loginHints: true, halugraphAi: AI_DEPS, files: AI_FILES, defaultShell: 'bash', ...(deps ? { autoStart: deps } : {}), ...over });
  const says = async (a: express.Express) => (await request(a).get('/api/agents/available?refresh=1')).body.autoStart;
  const launch = (a: express.Express, body: object) => request(a).post('/api/agents/launch').send(body);

  it('auto: only true, only with halugraph AI', () => {
    expect(parseLaunchRequest(AUTO)).toEqual(AUTO);
    for (const body of [{ ...AUTO, ai: undefined }, { agent: 'claude', auto: true, ...SIZE }, { ...AUTO, auto: false }, { ...AUTO, auto: 'true' }, { ...AUTO, auto: null }]) {
      expect(() => parseLaunchRequest(body), JSON.stringify(body)).toThrow('"auto" must be true');
    }
  });

  it('is offered and accepted once; its session says so; after that never again, also when the terminal is gone', async () => {
    const { state, deps } = world();
    const w = await hosted(deps);
    expect(await says(w.app)).toBe(true);
    const res = await launch(w.app, AUTO);
    expect(res.status).toBe(200);
    expect(res.body.terminal).toMatchObject({ agent: 'opencode', ai: 'halugraph', auto: true });
    expect(w.sessions[0].typed).toBe(AI_LINE);
    expect(state).toMatchObject({ allowed: true, started: 1 });
    expect(await says(w.app)).toBeUndefined();
    const again = await launch(w.app, AUTO);
    expect([again.status, w.sessions.length]).toEqual([409, 1]);
  });

  it('two pages that ask at the same moment start one', async () => {
    const w = await hosted(world().deps);
    const all = await Promise.all([1, 2, 3, 4].map(() => launch(w.app, AUTO)));
    expect(all.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
    expect(w.sessions).toHaveLength(1);
  });

  it.each<[string, Parameters<typeof world>[0], Parameters<typeof app>[0]]>([
    ['an agent was heard in this run', { seen: true }, {}],
    ['the user chose something else', { allowed: false }, {}],
    ['the choice cannot be read', { allowed: 'fails' }, {}],
    ['agent files of somebody else', {}, { agentFiles: async () => ({ changed: ['AGENTS.md'], count: 1 }) }],
    ['a note that cannot be read', {}, { agentFiles: async () => Promise.reject(new Error('broken')) }],
    ['the site does not list it', {}, { offer: ['claude'] }],
    ['the workspace has no files of it', {}, { files: [] }],
  ])('not when %s', async (_name, over, opts) => {
    const w = await hosted(world(over).deps, opts);
    expect(await says(w.app)).toBeUndefined();
    expect((await launch(w.app, AUTO)).status).toBe(409);
    expect(w.sessions).toEqual([]);
  });

  it('not without the seam (a local server), which has no choice to keep either', async () => {
    const w = await hosted(undefined);
    expect(await says(w.app)).toBeUndefined();
    expect((await launch(w.app, AUTO)).status).toBe(409);
    expect((await request(w.app).post('/api/agents/auto-start').send({ allowed: false })).status).toBe(404);
  });

  it('a refusal takes nothing: once the note is dealt with, it starts', async () => {
    let note: AgentFilesInfo | null = { changed: ['AGENTS.md'], count: 1 };
    const w = await hosted(world().deps, { agentFiles: async () => note });
    expect((await launch(w.app, AUTO)).status).toBe(409);
    note = null;
    expect(await says(w.app)).toBe(true);
    expect((await launch(w.app, AUTO)).status).toBe(200);
  });

  it('a launch by hand ends it for this run and is remembered: another AI as no, halugraph AI as yes', async () => {
    const other = world();
    const a = await hosted(other.deps);
    expect((await launch(a.app, { agent: 'claude', ...SIZE })).status).toBe(200);
    expect(other.state.allowed).toBe(false);
    expect((await launch(a.app, AUTO)).status).toBe(409);
    const own = world();
    const b = await hosted(own.deps);
    await launch(b.app, { agent: 'opencode', ...SIZE });
    expect(own.state.allowed).toBe(false);
    await launch(b.app, { agent: 'opencode', ai: 'halugraph', ...SIZE });
    expect(own.state.allowed).toBe(true);
    expect(await says(b.app)).toBeUndefined();
  });

  it('a launch by hand works when the choice cannot be written', async () => {
    const w = await hosted(world({ allowed: 'fails' }).deps);
    expect((await launch(w.app, { agent: 'claude', ...SIZE })).status).toBe(200);
  });

  it('a choice that could not be written holds in this run, is said, and is written by a later request', async () => {
    const { state, deps } = world();
    let locked = true;
    const { setAllowed } = deps;
    deps.setAllowed = async (v) => {
      if (locked) throw new Error('could not lock config file .git/config');
      await setAllowed(v);
    };
    const failed: string[] = [];
    deps.notWritten = (err) => void failed.push(String(err));
    const w = await hosted(deps);
    expect((await request(w.app).post('/api/agents/auto-start').send({ allowed: false })).status).toBe(200);
    expect(await says(w.app)).toBeUndefined();
    expect((await launch(w.app, AUTO)).status).toBe(409);
    expect([state.allowed, failed]).toEqual([true, ['Error: could not lock config file .git/config']]); // said once
    locked = false;
    expect(await says(w.app)).toBeUndefined();
    expect(state.allowed).toBe(false);
  });

  it('a lock that goes at once is waited for', async () => {
    const { state, deps } = world();
    const { setAllowed } = deps;
    let calls = 0;
    deps.setAllowed = async (v) => {
      if (calls++ === 0) throw new Error('locked');
      await setAllowed(v);
    };
    deps.notWritten = () => expect.unreachable();
    const w = await hosted(deps);
    await launch(w.app, { agent: 'claude', ...SIZE });
    expect(state.allowed).toBe(false);
  });

  it('a start whose terminal could not be opened gives the one start back', async () => {
    let full = true;
    const w = await hosted(world().deps, {
      createSession: async () => {
        if (full) throw new StoreError(409, '8 terminals are open');
        return terminal;
      },
    });
    expect((await launch(w.app, AUTO)).status).toBe(409);
    full = false;
    expect(await says(w.app)).toBe(true);
    expect((await launch(w.app, AUTO)).status).toBe(200);
  });

  it('a click that comes while the automatic start is still being checked wins', async () => {
    let go = (): void => undefined;
    const held = new Promise<void>((r) => (go = r));
    const w = await hosted({ agentSeen: () => false, allowed: () => held.then(() => true), setAllowed: async () => undefined });
    const auto = launch(w.app, AUTO).then((r) => r);
    await vi.waitFor(async () => expect((await launch(w.app, AUTO)).status).toBe(409)); // it is taken
    expect((await launch(w.app, { agent: 'claude', ...SIZE })).status).toBe(200);
    go();
    expect((await auto).status).toBe(409);
    expect(w.sessions.map((s) => s.opts.agent)).toEqual(['claude']);
  });

  it('POST /auto-start keeps the choice', async () => {
    const { state, deps } = world();
    const w = await hosted(deps);
    expect((await request(w.app).post('/api/agents/auto-start').send({ allowed: false })).body).toEqual({ allowed: false });
    expect(state.allowed).toBe(false);
    for (const body of [{}, { allowed: 'no' }, []]) expect((await request(w.app).post('/api/agents/auto-start').send(body)).status).toBe(400);
  });
});

describe('(halugraph AI) server.ts: HostedStartOptions.ai reaches the launcher (real server, real PTY)', () => {
  let restoreGuard: () => void = () => undefined;
  const saved: Record<string, string | undefined> = {};
  const KEYS = ['HALUGRAPH_AGENT_PATH', 'HALUGRAPH_HOME', 'HOME', 'USERPROFILE', 'PATH', 'Path'];
  const sockets: WebSocket[] = [];
  let s: RunningServer | undefined;
  let base: string;
  let aiDir: string;
  let deps: HalugraphAiDeps;
  let configKeys: string[] = [];

  const HOSTED = {
    publicUrl: 'https://halugraph.example/ada/my-synth/',
    basePath: '/ada/my-synth',
    storageScope: '12.p7',
    login: 'ada',
    project: 'my-synth',
    dashboardUrl: 'https://halugraph.example/ada/',
    signInUrl: 'https://halugraph.example/_/auth/login?return=%2Fada%2Fmy-synth%2F',
    version: HALUGRAPH_VERSION,
  };

  beforeAll(async () => {
    for (const k of KEYS) saved[k] = process.env[k];
    restoreGuard = applyOpenCodeGuard();
    configKeys = Object.keys(process.env).filter((k) => k.startsWith('OPENCODE_CONFIG')).sort();
    base = await tmp('hlg-agents-ai-');
    const fakes = path.join(base, 'fake agents ✨');
    // the fake `opencode` (POSIX sh; Windows .cmd for the detection only): its arguments and the two variables
    if (WIN) await file(path.join(fakes, 'opencode.cmd'), ['@echo off', 'if "%~1"=="--version" goto version', 'echo FAKE-OPENCODE', 'exit /b 0', ':version', 'echo 1.18.34', ''].join('\r\n'));
    else {
      await file(
        path.join(fakes, 'opencode'),
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.18.34; exit 0; fi\n' +
          'printf \'FAKE-OPENCODE argc=%s [%s] [%s] [%s] [%s] CONFIG=[%s] CONTENT=[%s]\\n\' "$#" "$1" "$2" "$3" "$4" "$OPENCODE_CONFIG" "$OPENCODE_CONFIG_CONTENT"\n',
      );
    }
    process.env.HALUGRAPH_AGENT_PATH = fakes;
    // the launcher execs `opencode` from the shell's PATH: the fake first (and HOME the test's own empty world)
    const key = WIN ? (Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ?? 'Path') : 'PATH';
    process.env[key] = `${fakes}${path.delimiter}${process.env[key] ?? ''}`;
    process.env.HALUGRAPH_HOME = path.join(base, 'hlghome');
    process.env.HOME = base;
    if (WIN) process.env.USERPROFILE = base;
    // the workspace's files in a folder with a space and unicode
    aiDir = path.join(base, 'halugraph ai ✨');
    deps = { model: 'gemini-3.8-flash', opencodeConfig: path.join(aiDir, 'opencode.json'), launcher: path.join(aiDir, 'opencode') };
    await file(deps.opencodeConfig, '{}\n', 0o600);
    await file(deps.launcher, aiLauncherScript(deps.opencodeConfig, deps.model), 0o700);
    const cfg = path.join(base, 'gitconfig');
    await fsp.writeFile(cfg, '');
    const env = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: base, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
    s = await startServer({ root: path.join(base, 'proj ✨'), port: 0, uiDir: null, git: { env }, hosted: { info: HOSTED, previewBaseUrl: 'https://abcdefghijklmnop.hlgpv.example/preview/', codexSandbox: 'none', ai: deps } });
  }, 60_000);

  afterAll(async () => {
    for (const ws of sockets) ws.terminate();
    await s?.close();
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    restoreGuard();
  });

  const call = (p: string, init: RequestInit = {}) => fetch(new URL(p, s!.url), { ...init, headers: { 'content-type': 'application/json', [TERMINAL_TOKEN_HEADER]: s!.terminalToken } });
  const available = async () => ((await (await call('api/agents/available?refresh=1')).json()) as { agents: AgentCliInfo[] }).agents;
  const launch = (body: unknown) => call('api/agents/launch', { method: 'POST', body: JSON.stringify(body) });

  /** Where a session's shell finds `program` (asked the way a session starts it): the launch refuses unless it is the fake. */
  function shellFinds(program: string): string {
    const shell = resolveShell('default');
    const env = terminalEnv(process.env, shell, { url: s!.url, root: base });
    const r = spawnSync(shell.file, [...shell.args, ...(shell.args.includes('-i') ? [] : ['-i']), '-c', `command -v ${program}`], { env, cwd: base, encoding: 'utf8', timeout: 30_000 });
    return (r.stdout ?? '').trim().split(/\r?\n/).pop() ?? '';
  }

  it('GET /available: OpenCode carries halugraphAi {model} while the two files exist; gone → absent, and the launch says to restart', async () => {
    expect((await available())[2]).toMatchObject({ id: 'opencode', found: true, halugraphAi: { model: 'gemini-3.8-flash' }, firstPrompt: false, modelHint: OPENCODE_SIGN_IN_HINT });
    await fsp.rename(deps.opencodeConfig, `${deps.opencodeConfig}.away`);
    try {
      expect((await available())[2].halugraphAi).toBeUndefined();
      const res = await launch({ agent: 'opencode', ai: 'halugraph', cols: 80, rows: 24 });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual(HALUGRAPH_AI_RESTART_REFUSAL);
    } finally {
      await fsp.rename(`${deps.opencodeConfig}.away`, deps.opencodeConfig);
    }
    expect((await available())[2].halugraphAi).toEqual({ model: 'gemini-3.8-flash' });
  });

  it(
    WIN
      ? '(Windows: the default shell is not POSIX — the counterpart of the real bash run on Linux / macOS) → 409 "halugraph AI starts from a bash terminal"'
      : '(POSIX: the launcher is a sh script) the real shell runs the launcher: the fake opencode gets exactly --model halugraph/<model> --prompt <prompt>, and OPENCODE_CONFIG / OPENCODE_CONFIG_CONTENT; the server env and model check unchanged',
    async () => {
      if (WIN) {
        const res = await launch({ agent: 'opencode', ai: 'halugraph', cols: 80, rows: 24 });
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual(HALUGRAPH_AI_SHELL_REFUSAL);
        return;
      }
      const found = shellFinds('opencode');
      expect(found, `the terminal's shell finds "${found}", not the fake: refusing to launch (a test never starts a real agent)`).toContain('fake agents');
      const res = await launch({ agent: 'opencode', ai: 'halugraph', cols: 100, rows: 30 });
      const body = (await res.json()) as { terminal: TerminalInfo; ai?: string; firstPrompt?: boolean };
      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(body.ai).toBe('halugraph');
      expect(body).not.toHaveProperty('firstPrompt');
      expect(body.terminal).toMatchObject({ kind: 'agent', agent: 'opencode', ai: 'halugraph', title: 'OpenCode · halugraph AI' });
      const u = new URL(`ws/terminal/${encodeURIComponent(body.terminal.id)}`, s!.url.replace(/^http/, 'ws'));
      u.searchParams.set('token', s!.terminalToken);
      const ws = new WebSocket(u.href, { origin: new URL(s!.url).origin });
      sockets.push(ws);
      let out = '';
      ws.on('message', (data, isBinary) => {
        if (isBinary) out += Buffer.from(data as Buffer).toString('utf8');
      });
      const plain = () => stripAnsi(out).replace(/\r|\n/g, '');
      const keyFile = path.posix.join(path.posix.dirname(deps.opencodeConfig), 'ai.key');
      const content = `{"enabled_providers":["halugraph"],"disabled_providers":["opencode"],"small_model":"halugraph/gemini-3.8-flash","provider":{"halugraph":{"npm":"@ai-sdk/google","options":{"baseURL":"http://127.0.0.1:7078/v1beta","apiKey":"{file:${keyFile}}"}}}}`;
      const expected = `FAKE-OPENCODE argc=4 [--model] [halugraph/gemini-3.8-flash] [--prompt] [${AGENT_PROMPT}] CONFIG=[${deps.opencodeConfig}] CONTENT=[${content}]`;
      expect(await until(() => plain().includes(expected), 20_000), plain().slice(-1200)).toBe(true);
      // the session list keeps ai (a reload / another tab sees how it was started)
      const list = (await (await call('api/terminals')).json()) as { terminals: TerminalInfo[] };
      expect(list.terminals.find((t) => t.id === body.terminal.id)).toMatchObject({ ai: 'halugraph', title: 'OpenCode · halugraph AI' });
      // the server's own environment and model check are untouched
      expect(Object.keys(process.env).filter((k) => k.startsWith('OPENCODE_CONFIG')).sort()).toEqual(configKeys);
      expect(process.env.OPENCODE_CONFIG).toBeUndefined();
      expect(process.env.OPENCODE_CONFIG_CONTENT).toBe('{"disabled_providers":["opencode"]}'); // the guard's, not the launcher's
      expect((await available())[2]).toMatchObject({ firstPrompt: false, modelHint: OPENCODE_SIGN_IN_HINT });
    },
    60_000,
  );

  it('a bad HostedStartOptions.ai refuses to start (StartupError naming the field)', async () => {
    const root = path.join(base, 'other ✨');
    const hosted = (ai: unknown) => ({ info: HOSTED, previewBaseUrl: 'https://abcdefghijklmnop.hlgpv.example/preview/', codexSandbox: 'none' as const, ai: ai as HalugraphAiDeps });
    for (const [ai, field] of [
      [{ ...deps, model: 'x' }, 'ai.model'],
      [{ ...deps, model: 'models/gemini-3.8-flash' }, 'ai.model'],
      [{ ...deps, models: [] }, 'ai.models'],
      [{ ...deps, models: ['gemini-helium', deps.model] }, 'ai.models'],
      [{ ...deps, models: [deps.model, deps.model] }, 'ai.models'],
      [{ ...deps, models: deps.model }, 'ai.models'],
      [{ ...deps, opencodeConfig: 'halugraph-ai/opencode.json' }, 'ai.opencodeConfig'],
      [{ ...deps, launcher: 'opencode' }, 'ai.launcher'],
      [{ ...deps, launcher: '' }, 'ai.launcher'],
      ['yes', 'ai'],
      [null, 'ai'],
    ] as [unknown, string][]) {
      await expect(startServer({ root, port: 0, uiDir: null, hosted: hosted(ai) }), field).rejects.toThrow(new RegExp(`^hosted: ${field.replace('.', '\\.')} `));
    }
  });
});

describe('(halugraph AI) a local server (real server): no capability, the local refusal', () => {
  it('local mode never has halugraphAi, and a halugraph AI launch is refused with the local text', async () => {
    const saved = { home: process.env.HALUGRAPH_HOME, HOME: process.env.HOME, agentPath: process.env.HALUGRAPH_AGENT_PATH };
    const base = await tmp('hlg-agents-ai-local-');
    const fakes = path.join(base, 'fake agents ✨');
    await fakeAgentCli(fakes, 'opencode', '1.18.34');
    process.env.HALUGRAPH_AGENT_PATH = fakes;
    process.env.HALUGRAPH_HOME = path.join(base, 'hlghome');
    process.env.HOME = base;
    const restoreGuard = applyOpenCodeGuard();
    const cfg = path.join(base, 'gitconfig');
    await fsp.writeFile(cfg, '');
    const env = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: base, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
    const s = await startServer({ root: path.join(base, 'proj'), port: 0, uiDir: null, git: { env } });
    try {
      const headers = { 'content-type': 'application/json', [TERMINAL_TOKEN_HEADER]: s.terminalToken };
      const { agents } = (await (await fetch(new URL('api/agents/available?refresh=1', s.url), { headers })).json()) as { agents: AgentCliInfo[] };
      expect(agents[2]).toMatchObject({ id: 'opencode', found: true });
      expect(agents[2].halugraphAi).toBeUndefined();
      const res = await fetch(new URL('api/agents/launch', s.url), { method: 'POST', headers, body: JSON.stringify({ agent: 'opencode', ai: 'halugraph', cols: 80, rows: 24 }) });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual(HALUGRAPH_AI_LOCAL_REFUSAL);
      expect(((await (await fetch(new URL('api/terminals', s.url), { headers })).json()) as { terminals: TerminalInfo[] }).terminals).toEqual([]);
    } finally {
      await s.close();
      restoreGuard();
      for (const [k, v] of [['HALUGRAPH_HOME', saved.home], ['HOME', saved.HOME], ['HALUGRAPH_AGENT_PATH', saved.agentPath]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }, 60_000);
});
