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
import { TERMINAL_TOKEN_HEADER } from '../../shared/api';
import { makeRng } from '../../shared/testHelpers';
import type { AgentCliInfo, TerminalInfo, TerminalShellKind } from '../../shared/types';
import { StoreError, isStoreError } from '../paths';
import { AGENT_PROMPT } from '../platform';
import { startServer, type RunningServer } from '../server';
import { removeTree } from '../testSpawn';
import {
  AgentDetector,
  CLAUDE_INSTALL_HINT,
  CODEX_INSTALL_HINT,
  CODEX_DEVICE_AUTH_HINT,
  CODEX_HOSTED_SANDBOX_ARGS,
  CODEX_OUTDATED_HINT,
  agentLauncher,
  codexAuthFile,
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
  type VersionOutput,
} from './agents';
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

async function until(fn: () => boolean, ms: number): Promise<boolean> {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return fn();
}

// ---------------------------------------------------------------------------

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

  it('never throws on random input (seeded)', () => {
    const seed = 5150;
    const rng = makeRng(seed);
    const alphabet = 'codex-cli 0123456789.()\n\r\u001b[m ClaudeCodev-+';
    for (let i = 0; i < 2000; i++) {
      const s = Array.from({ length: rng.int(41) }, () => alphabet[rng.int(alphabet.length)]).join('');
      for (const agent of ['claude', 'codex'] as const) {
        const r = parseAgentVersion(agent, s);
        if (r.version !== undefined) expect(r.version, `seed ${seed} input ${JSON.stringify(s)}`).toMatch(/^\d+\.\d+\.\d+/);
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

  it('a missing file answers with an error, never throws', async () => {
    const out = await probeVersion(path.join(os.tmpdir(), 'hlg-surely-missing-⌘', WIN ? 'claude.exe' : 'claude'));
    expect(out.code).toBeNull();
    expect(out.error ?? '').not.toBe('');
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

  it('lists claude then codex and caches for the TTL', async () => {
    const { detector, calls, tick } = await setup();
    const first = await detector.available();
    expect(first.map((a) => a.id)).toEqual(['claude', 'codex']);
    expect(first[1]).toMatchObject({ found: false });
    tick(9_999);
    expect(await detector.available()).toBe(first);
    expect(calls).toHaveLength(1);
    tick(1);
    await detector.available();
    expect(calls).toHaveLength(2);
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
  it('accepts claude / codex with whole-number sizes', () => {
    expect(parseLaunchRequest({ agent: 'codex', cols: 120, rows: 40, extra: 1 })).toEqual({ agent: 'codex', cols: 120, rows: 40 });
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

describe('agent routes (registerAgentRoutes)', () => {
  const terminal: TerminalInfo = { id: 't1', title: 'Claude Code', kind: 'agent', agent: 'claude', shell: 'bash', cols: 80, rows: 24, running: true, createdAt: '2026-09-30T00:00:00.000Z' };
  const shellOf = (kind: TerminalShellKind): ResolvedShell => ({ kind, file: '/bin/sh', args: [], title: kind });

  async function app(opts: { claude?: Partial<VersionOutput> | 'missing'; codex?: Partial<VersionOutput> | 'missing'; shell?: TerminalShellKind; createSession?: (r: CreateSessionOptions) => Promise<TerminalInfo> } = {}) {
    const dir = await tmp();
    if (opts.claude !== 'missing') await bin(dir, 'claude');
    if (opts.codex !== 'missing') await bin(dir, 'codex');
    const outputs: Record<string, Partial<VersionOutput>> = {
      claude: opts.claude && opts.claude !== 'missing' ? opts.claude : { output: '2.1.285 (Claude Code)' },
      codex: opts.codex && opts.codex !== 'missing' ? opts.codex : { output: 'codex-cli 0.159.2' },
    };
    const { probe, calls } = probeFor(outputs);
    const detector = new AgentDetector({ env: { PATH: dir }, probe });
    const sessions: { opts: CreateSessionOptions; typed: string }[] = [];
    const a = express();
    a.use(express.json());
    a.use(
      '/api/agents',
      registerAgentRoutes(express.Router(), {
        detector,
        platform: 'linux',
        createSession:
          opts.createSession ??
          (async (o) => {
            const typed = typeof o.initialCommand === 'function' ? o.initialCommand(shellOf(opts.shell ?? 'bash')) : (o.initialCommand ?? '');
            sessions.push({ opts: o, typed });
            return { ...terminal, title: o.title ?? '', agent: o.agent, cols: o.cols, rows: o.rows };
          }),
      }),
    );
    a.use(((err, _req, res, _next) => {
      if (isStoreError(err)) res.status(err.status).json(err.hint ? { error: err.message, hint: err.hint } : { error: err.message });
      else res.status(500).json({ error: String(err) });
    }) as express.ErrorRequestHandler);
    return { app: a, sessions, calls, dir };
  }

  it('GET /api/agents/available lists both CLIs, uncached by the browser; ?refresh=1 looks again', async () => {
    const { app: a, calls } = await app({ codex: 'missing' });
    const res = await request(a).get('/api/agents/available');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const agents = res.body.agents as AgentCliInfo[];
    expect(agents.map((x) => [x.id, x.found, x.version])).toEqual([
      ['claude', true, '2.1.285'],
      ['codex', false, undefined],
    ]);
    await request(a).get('/api/agents/available');
    expect(calls).toHaveLength(1);
    await request(a).get('/api/agents/available?refresh=1');
    expect(calls).toHaveLength(2);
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
async function fakeAgentCli(dir: string, agent: 'claude' | 'codex', version: string): Promise<void> {
  const tag = `FAKE-${agent.toUpperCase()}`;
  if (WIN) {
    await file(path.join(dir, `${agent}.cmd`), ['@echo off', 'if "%~1"=="--version" goto version', `echo ${tag} arg1=[%~1]`, 'exit /b 0', ':version', `echo ${version}`, ''].join('\r\n'));
  } else {
    await file(path.join(dir, agent), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo '${version}'; exit 0; fi\nprintf '${tag} argc=%s arg1=[%s]\\n' "$#" "$1"\n`);
  }
}

describe('agentLauncher() in a real server (real PTY, real shell, fake CLIs on PATH)', () => {
  const running: RunningServer[] = [];
  const sockets: WebSocket[] = [];
  const savedPath = { PATH: process.env.PATH, Path: process.env.Path, home: process.env.HALUGRAPH_HOME, HOME: process.env.HOME };
  let s: RunningServer;
  let token: string;
  let base: string;

  beforeAll(async () => {
    base = await tmp('hlg-agents-srv-');
    const fakes = path.join(base, 'fake agents ✨');
    await fakeAgentCli(fakes, 'claude', '2.1.285 (Claude Code)');
    await fakeAgentCli(fakes, 'codex', '0.1.2504251709');
    // the server's PATH (detection) is the shells' PATH too: prepend the fakes for this worker only
    const key = WIN ? Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ?? 'Path' : 'PATH';
    process.env[key] = `${fakes}${path.delimiter}${process.env[key] ?? ''}`;
    process.env.HALUGRAPH_HOME = path.join(base, 'hlghome');
    // The shells must not read the user's profile: one that puts a real `claude` before the fakes (seen:
    // ~/.bashrc prepending ~/.local/bin) made this test start the REAL Claude Code. Like the e2e harness,
    // HOME is the test's own (empty) world — for the server and so for every shell it starts.
    process.env.HOME = base;
    const cfg = path.join(base, 'gitconfig');
    await fsp.writeFile(cfg, '');
    const env = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: base, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
    const uiDir = path.join(base, 'ui');
    await file(path.join(uiDir, 'index.html'), '<!doctype html><html><head><title>halugraph</title></head><body></body></html>', 0o644);
    s = await startServer({ root: path.join(base, 'proj ✨'), port: 0, uiDir, git: { env }, terminalPlugins: [agentLauncher()] });
    running.push(s);
    const html = await (await fetch(s.url)).text();
    token = /<meta name="halugraph-terminal-token" content="([^"]+)">/.exec(html)![1];
  }, 60_000);

  afterAll(async () => {
    for (const ws of sockets) ws.terminate();
    await Promise.all(running.map((r) => r.close()));
    for (const [k, v] of [['PATH', savedPath.PATH], ['Path', savedPath.Path], ['HALUGRAPH_HOME', savedPath.home], ['HOME', savedPath.HOME]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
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
    const codex = await detectAgent('codex', { env, probe, codexLoginHint: true });
    expect(codex).toMatchObject({ found: true, version: '0.159.2', hint: CODEX_DEVICE_AUTH_HINT });
    expect(codex.outdated).toBeUndefined();
    expect(CODEX_DEVICE_AUTH_HINT).toContain('codex login --device-auth');
    expect((await detectAgent('claude', { env, probe, codexLoginHint: true })).hint).toBeUndefined();
    expect((await detectAgent('codex', { env, probe })).hint).toBeUndefined(); // local mode: no check
    await fsp.mkdir(path.join(home, '.codex'));
    await fsp.writeFile(path.join(home, '.codex', 'auth.json'), '{}');
    expect((await detectAgent('codex', { env, probe, codexLoginHint: true })).hint).toBeUndefined();
    await fsp.rm(path.join(home, '.codex'), { recursive: true });
    const outdated = await detectAgent('codex', { env, probe: probeFor({ codex: { output: '0.1.2504251709' } }).probe, codexLoginHint: true });
    expect(outdated.hint).toBe(CODEX_OUTDATED_HINT);
    expect((await detectAgent('codex', { env: { PATH: '', HOME: home }, codexLoginHint: true })).hint).toBe(CODEX_INSTALL_HINT);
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
