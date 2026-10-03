/**
 * The dependency report (spec §14.2): `dependencyReport` (the four checks) and `formatReport` (`halugraph check`).
 *
 * The decisions are tested with an injected probe runner and empty files on a fake PATH (`findExecutable` only needs
 * them to exist), so the Windows and macOS rules run on every OS. Real processes (fake programs on a temp PATH) prove
 * the runner: what it reads, a hang killed at the injected limit with nothing left behind, the real `detectAgent`.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DESKTOP_TEXT, NODE_MIN_MAJOR } from '../../shared/desktop';
import type { DependencyReport, DependencyRow } from '../../shared/api';
import type { AgentCli, AgentCliInfo } from '../../shared/types';
import { PYTHON_PROBE, dependencyReport, formatReport, runProbe, type ProbeResult, type ProbeRunner } from './deps';

const WIN = process.platform === 'win32';
const SPEC = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'docs', 'spec.md'), 'utf8');

const dirs: string[] = [];
async function tmp(): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg deps ✨-')));
  dirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(dirs.map((d) => fsp.rm(d, { recursive: true, force: true })));
});

/** Empty files on a fake PATH (enough for `findExecutable` with the Windows rules; POSIX needs the x bit). */
async function bin(names: string[]): Promise<string> {
  const dir = path.join(await tmp(), 'bin dir');
  await fsp.mkdir(dir, { recursive: true });
  for (const n of names) await fsp.writeFile(path.join(dir, n), '', { mode: 0o755 });
  return dir;
}

interface Call {
  file: string;
  args: readonly string[];
}

/** A probe runner answering by the file's base name (without extension). Unknown names: not runnable. */
function fakeRunner(answers: Record<string, ProbeResult | ((args: readonly string[]) => ProbeResult)>): { run: ProbeRunner; calls: Call[] } {
  const calls: Call[] = [];
  const run: ProbeRunner = async (file, args) => {
    calls.push({ file, args });
    const key = path.basename(file).replace(/\.(exe|cmd|bat)$/i, '');
    const a = answers[key];
    if (!a) return { code: null, stdout: '', timedOut: false, error: 'ENOENT' };
    return typeof a === 'function' ? a(args) : a;
  };
  return { run, calls };
}
const ok = (stdout: string): ProbeResult => ({ code: 0, stdout, timedOut: false });
const exit = (code: number, stdout = ''): ProbeResult => ({ code, stdout, timedOut: false });

/** No agent found (the agent check is injected unless a test is about it). */
const noAgents = async (id: AgentCli): Promise<AgentCliInfo> => ({ id, found: false });

const rowOf = (r: DependencyReport, id: DependencyRow['id']): DependencyRow => r.rows.find((x) => x.id === id)!;

describe('dependencyReport — the rows', () => {
  it('node, git, python, agent in this order; ok only when every required row is ok; os, checkedAt from the clock', async () => {
    const dir = await bin(['git', 'python3']);
    const { run } = fakeRunner({ git: ok('git version 2.44.0\n'), python3: ok('3.12.4') });
    const r = await dependencyReport({ platform: 'linux', env: { PATH: dir }, now: () => Date.UTC(2026, 9, 3, 12), nodeVersion: '22.20.0', run, detectAgent: noAgents });
    expect(r.rows.map((x) => x.id)).toEqual(['node', 'git', 'python', 'agent']);
    expect(r.os).toBe('linux');
    expect(r.checkedAt).toBe('2026-10-03T12:00:00.000Z');
    expect(rowOf(r, 'node')).toMatchObject({ status: 'ok', found: '22.20.0', label: 'Node.js 22 or newer', required: true });
    expect(rowOf(r, 'git')).toMatchObject({ status: 'ok', found: '2.44.0', label: 'Git' });
    expect(rowOf(r, 'python')).toMatchObject({ status: 'ok', found: '3.12.4', label: 'Python 3.8 or newer' });
    expect(rowOf(r, 'agent')).toMatchObject({ status: 'missing', required: false, label: DESKTOP_TEXT.agentRowLabel });
    expect(r.ok).toBe(true); // the agent row is recommended, not required
  });

  it('node: the running version by default; an older major is "old", the minimum itself is ok', async () => {
    const dir = await bin([]);
    const { run } = fakeRunner({});
    const def = await dependencyReport({ platform: 'linux', env: { PATH: dir }, run, detectAgent: noAgents });
    expect(rowOf(def, 'node')).toMatchObject({ status: 'ok', found: process.versions.node });
    const old = await dependencyReport({ platform: 'linux', env: { PATH: dir }, nodeVersion: '20.11.1', run, detectAgent: noAgents });
    expect(rowOf(old, 'node')).toMatchObject({ status: 'old', found: '20.11.1' });
    expect(old.ok).toBe(false);
    const min = await dependencyReport({ platform: 'linux', env: { PATH: dir }, nodeVersion: `${NODE_MIN_MAJOR}.0.0`, run, detectAgent: noAgents });
    expect(rowOf(min, 'node').status).toBe('ok');
  });

  it('git: missing when not on the PATH (never run), or when it does not answer like git', async () => {
    const empty = await bin([]);
    const none = fakeRunner({ git: ok('git version 2.44.0') });
    const r = await dependencyReport({ platform: 'linux', env: { PATH: empty }, run: none.run, detectAgent: noAgents });
    expect(rowOf(r, 'git')).toMatchObject({ status: 'missing' });
    expect(rowOf(r, 'git').found).toBeUndefined();
    expect(none.calls.filter((c) => path.basename(c.file) === 'git')).toEqual([]);
    expect(r.ok).toBe(false);
    const dir = await bin(['git']);
    for (const answer of [exit(1, 'git version 2.44.0'), ok('not git at all'), { code: null, stdout: '', timedOut: true }]) {
      const { run } = fakeRunner({ git: answer });
      const bad = await dependencyReport({ platform: 'linux', env: { PATH: dir }, run, detectAgent: noAgents });
      expect(rowOf(bad, 'git').status, JSON.stringify(answer)).toBe('missing');
    }
  });

  it('git runs as `git --version` with the given environment, found through the PATH of that environment', async () => {
    const dir = await bin(['git']);
    const calls: { file: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
    const run: ProbeRunner = async (file, args, opts) => {
      calls.push({ file, args, env: opts.env });
      return ok('git version 2.51.0.windows.1');
    };
    const env = { PATH: dir, MARK: 'yes' };
    const r = await dependencyReport({ platform: 'linux', env, run, detectAgent: noAgents });
    const git = calls.find((c) => path.basename(c.file) === 'git')!;
    expect(git.file).toBe(path.join(dir, 'git'));
    expect(git.args).toEqual(['--version']);
    expect(git.env.MARK).toBe('yes');
    expect(rowOf(r, 'git').found).toBe('2.51.0.windows.1');
  });

  it('macOS: a git at an Apple stub path is never run when xcode-select -p fails (it would pop up the installer)', async () => {
    const dir = await bin(['git', 'xcode-select']);
    const stub = path.join(dir, 'git');
    const failing = fakeRunner({ 'xcode-select': exit(2), git: ok('git version 2.39.5 (Apple Git-154)') });
    const r = await dependencyReport({ platform: 'darwin', env: { PATH: dir }, run: failing.run, detectAgent: noAgents, xcodeSelect: path.join(dir, 'xcode-select'), xcodeGuarded: [stub] });
    expect(rowOf(r, 'git').status).toBe('missing');
    expect(failing.calls.map((c) => path.basename(c.file))).not.toContain('git');
    expect(failing.calls.find((c) => path.basename(c.file) === 'xcode-select')?.args).toEqual(['-p']);
    expect(r.os).toBe('macos');

    const working = fakeRunner({ 'xcode-select': ok('/Library/Developer/CommandLineTools\n'), git: ok('git version 2.39.5 (Apple Git-154)') });
    const r2 = await dependencyReport({ platform: 'darwin', env: { PATH: dir }, run: working.run, detectAgent: noAgents, xcodeSelect: path.join(dir, 'xcode-select'), xcodeGuarded: [stub] });
    expect(rowOf(r2, 'git')).toMatchObject({ status: 'ok', found: '2.39.5' });
  });

  it('macOS: a git elsewhere (Homebrew) runs without asking xcode-select; Linux never asks it', async () => {
    const dir = await bin(['git', 'xcode-select']);
    for (const platform of ['darwin', 'linux'] as const) {
      const { run, calls } = fakeRunner({ 'xcode-select': exit(2), git: ok('git version 2.47.0') });
      const r = await dependencyReport({ platform, env: { PATH: dir }, run, detectAgent: noAgents, xcodeSelect: path.join(dir, 'xcode-select'), xcodeGuarded: ['/usr/bin/git'] });
      expect(rowOf(r, 'git').status, platform).toBe('ok');
      expect(calls.map((c) => path.basename(c.file)), platform).not.toContain('xcode-select');
    }
  });

  it('xcode-select is asked once per report, also when git and python3 both sit at Apple stub paths', async () => {
    const dir = await bin(['git', 'python3', 'xcode-select']);
    const { run, calls } = fakeRunner({ 'xcode-select': ok('/Library/Developer/CommandLineTools'), git: ok('git version 2.39.5'), python3: ok('3.9.6') });
    const r = await dependencyReport({ platform: 'darwin', env: { PATH: dir }, run, detectAgent: noAgents, xcodeSelect: path.join(dir, 'xcode-select'), xcodeGuarded: [path.join(dir, 'git'), path.join(dir, 'python3')] });
    expect(calls.filter((c) => path.basename(c.file) === 'xcode-select')).toHaveLength(1);
    expect(rowOf(r, 'python')).toMatchObject({ status: 'ok', found: '3.9.6' });
  });

  it('Windows rules (on every OS): git found by PATHEXT; without Git Bash the row is missing with the problem and the Windows link', async () => {
    const dir = await bin(['git.exe']);
    const { run } = fakeRunner({ git: ok('git version 2.51.0.windows.1') });
    const withBash = await dependencyReport({ platform: 'win32', env: { Path: dir, PATHEXT: '.EXE' }, run, detectAgent: noAgents, gitBash: () => 'C:\\Program Files\\Git\\bin\\bash.exe' });
    expect(rowOf(withBash, 'git')).toMatchObject({ status: 'ok', found: '2.51.0.windows.1' });
    expect(withBash.os).toBe('windows');
    const noBash = await dependencyReport({ platform: 'win32', env: { Path: dir, PATHEXT: '.EXE' }, run, detectAgent: noAgents, gitBash: () => null });
    const git = rowOf(noBash, 'git');
    expect(git).toMatchObject({ status: 'missing', problem: DESKTOP_TEXT.gitBashMissing, found: '2.51.0.windows.1' });
    expect(git.links).toEqual([{ label: 'Get Git', url: 'https://git-scm.com/downloads/win' }]);
    expect(noBash.ok).toBe(false);
  });

  it('Windows: Git Bash is looked up with the report environment by default (findGitBash), not asked for on other OSes', async () => {
    const dir = await bin(['git.exe']);
    const { run } = fakeRunner({ git: ok('git version 2.51.0.windows.1') });
    const seen: NodeJS.ProcessEnv[] = [];
    const gitBash = (env: NodeJS.ProcessEnv) => {
      seen.push(env);
      return null;
    };
    await dependencyReport({ platform: 'win32', env: { Path: dir, PATHEXT: '.EXE', ProgramFiles: 'C:\\PF' }, run, detectAgent: noAgents, gitBash });
    expect(seen).toHaveLength(1);
    expect(seen[0].ProgramFiles).toBe('C:\\PF');
    const lin = await bin(['git']);
    await dependencyReport({ platform: 'linux', env: { PATH: lin }, run: fakeRunner({ git: ok('git version 2.44.0') }).run, detectAgent: noAgents, gitBash });
    expect(seen).toHaveLength(1);
    // the default lookup with no Git anywhere (a fake env, on any OS): not found
    const r = await dependencyReport({ platform: 'win32', env: { Path: dir, PATHEXT: '.EXE', ProgramFiles: path.join(dir, 'none'), LOCALAPPDATA: path.join(dir, 'none') }, run, detectAgent: noAgents });
    if (!WIN || !fs.existsSync('C:\\Program Files\\Git\\bin\\bash.exe')) expect(rowOf(r, 'git').problem).toBe(DESKTOP_TEXT.gitBashMissing);
  });
});

describe('dependencyReport — python (the order and probe of tools/cmd/halugraph-client)', () => {
  it('the probe: -S -c with a script that prints the version and exits 0 only for 3.8 or newer', async () => {
    expect(PYTHON_PROBE).toContain('sys.version_info[:2] >= (3, 8)');
    expect(PYTHON_PROBE).not.toMatch(/["%]/); // safe inside a cmd.exe command line (a .cmd shim)
    const dir = await bin(['python3']);
    const { run, calls } = fakeRunner({ python3: ok('3.12.4') });
    await dependencyReport({ platform: 'linux', env: { PATH: dir }, run, detectAgent: noAgents });
    expect(calls.find((c) => path.basename(c.file) === 'python3')?.args).toEqual(['-S', '-c', PYTHON_PROBE]);
  });

  it('$HALUGRAPH_PYTHON first: a working one is used and nothing else is run', async () => {
    const dir = await bin(['python3', 'mypy3']);
    const { run, calls } = fakeRunner({ mypy3: ok('3.13.1'), python3: ok('3.12.4') });
    const r = await dependencyReport({ platform: 'linux', env: { PATH: dir, HALUGRAPH_PYTHON: 'mypy3' }, run, detectAgent: noAgents });
    expect(rowOf(r, 'python')).toMatchObject({ status: 'ok', found: '3.13.1' });
    expect(calls.map((c) => path.basename(c.file))).not.toContain('python3');
  });

  it('$HALUGRAPH_PYTHON as a path (spaces, unicode) is run as given; a broken one falls through to python3', async () => {
    const base = await tmp();
    const custom = path.join(base, 'my python ✨', 'python');
    await fsp.mkdir(path.dirname(custom), { recursive: true });
    await fsp.writeFile(custom, '', { mode: 0o755 });
    const dir = await bin(['python3']);
    const good = fakeRunner({ python: ok('3.11.2'), python3: ok('3.12.4') });
    const r = await dependencyReport({ platform: 'linux', env: { PATH: dir, HALUGRAPH_PYTHON: custom }, run: good.run, detectAgent: noAgents });
    expect(good.calls[good.calls.findIndex((c) => path.basename(c.file) === 'python')].file).toBe(custom);
    expect(rowOf(r, 'python').found).toBe('3.11.2');
    const broken = fakeRunner({ python: exit(127), python3: ok('3.12.4') });
    const r2 = await dependencyReport({ platform: 'linux', env: { PATH: dir, HALUGRAPH_PYTHON: custom }, run: broken.run, detectAgent: noAgents });
    expect(rowOf(r2, 'python').found).toBe('3.12.4');
  });

  it('a Microsoft Store stub (exit 9009, nothing printed) is skipped; the next candidate answers', async () => {
    const dir = await bin(['python3.exe', 'python.exe']);
    const { run } = fakeRunner({ python3: exit(9009), python: ok('3.12.4') });
    const r = await dependencyReport({ platform: 'win32', env: { Path: dir, PATHEXT: '.EXE' }, run, detectAgent: noAgents, gitBash: () => null });
    expect(rowOf(r, 'python')).toMatchObject({ status: 'ok', found: '3.12.4' });
  });

  it('3.7 only → "old" with its version; 3.7 then 3.12 → ok (the first that passes wins)', async () => {
    const dir = await bin(['python3', 'python']);
    const old = fakeRunner({ python3: exit(1, '3.7.9') });
    const r = await dependencyReport({ platform: 'linux', env: { PATH: dir }, run: old.run, detectAgent: noAgents });
    expect(rowOf(r, 'python')).toMatchObject({ status: 'old', found: '3.7.9' });
    expect(r.ok).toBe(false);
    const both = fakeRunner({ python3: exit(1, '3.7.9'), python: ok('3.12.4') });
    const r2 = await dependencyReport({ platform: 'linux', env: { PATH: dir }, run: both.run, detectAgent: noAgents });
    expect(rowOf(r2, 'python')).toMatchObject({ status: 'ok', found: '3.12.4' });
  });

  it('junk output, a timeout or a version line that is not one → skipped; nothing → missing', async () => {
    const dir = await bin(['python3', 'python']);
    const { run } = fakeRunner({ python3: ok('Python was not found; run without arguments to install from the Microsoft Store'), python: { code: null, stdout: '', timedOut: true } });
    const r = await dependencyReport({ platform: 'linux', env: { PATH: dir }, run, detectAgent: noAgents });
    expect(rowOf(r, 'python').status).toBe('missing');
    expect(rowOf(r, 'python').found).toBeUndefined();
  });

  it('py -3 only on Windows (the rules on every OS), after python3 and python', async () => {
    const posix = await bin(['py']);
    const p = fakeRunner({ py: ok('3.12.4') });
    const r = await dependencyReport({ platform: 'linux', env: { PATH: posix }, run: p.run, detectAgent: noAgents });
    expect(rowOf(r, 'python').status).toBe('missing');
    expect(p.calls.map((c) => path.basename(c.file))).not.toContain('py');

    const win = await bin(['py.exe', 'python.exe']);
    const w = fakeRunner({ python: exit(9009), py: (args) => (args[0] === '-3' ? ok('3.12.4') : exit(2)) });
    const r2 = await dependencyReport({ platform: 'win32', env: { Path: win, PATHEXT: '.EXE' }, run: w.run, detectAgent: noAgents, gitBash: () => null });
    expect(rowOf(r2, 'python')).toMatchObject({ status: 'ok', found: '3.12.4' });
    const order = w.calls.map((c) => path.basename(c.file).toLowerCase()).filter((n) => n.startsWith('py'));
    expect(order).toEqual(['python.exe', 'py.exe']);
    expect(w.calls.find((c) => path.basename(c.file).toLowerCase() === 'py.exe')?.args).toEqual(['-3', '-S', '-c', PYTHON_PROBE]);
  });

  it('macOS: python3 at an Apple stub path is skipped without running when xcode-select fails', async () => {
    const dir = await bin(['python3', 'xcode-select']);
    const { run, calls } = fakeRunner({ 'xcode-select': exit(2), python3: ok('3.9.6') });
    const r = await dependencyReport({ platform: 'darwin', env: { PATH: dir }, run, detectAgent: noAgents, xcodeSelect: path.join(dir, 'xcode-select'), xcodeGuarded: [path.join(dir, 'python3')] });
    expect(rowOf(r, 'python').status).toBe('missing');
    expect(calls.map((c) => path.basename(c.file))).not.toContain('python3');
  });
});

describe('dependencyReport — the agent row', () => {
  it('no agent: missing, three links in the table order, the detail names each', async () => {
    const dir = await bin([]);
    const r = await dependencyReport({ platform: 'linux', env: { PATH: dir }, run: fakeRunner({}).run, detectAgent: noAgents });
    const agent = rowOf(r, 'agent');
    expect(agent.status).toBe('missing');
    expect(agent.links.map((l) => l.label)).toEqual(['Claude Code', 'Codex', 'OpenCode']);
  });

  it('found agents are listed with their versions in the table order (a version-less one by name)', async () => {
    const dir = await bin([]);
    const detect = async (id: AgentCli): Promise<AgentCliInfo> =>
      id === 'claude' ? { id, found: true, version: '2.1.76' } : id === 'opencode' ? { id, found: true } : { id, found: false };
    const r = await dependencyReport({ platform: 'linux', env: { PATH: dir }, run: fakeRunner({}).run, detectAgent: detect });
    expect(rowOf(r, 'agent')).toMatchObject({ status: 'ok', found: 'Claude Code 2.1.76, OpenCode' });
  });

  it('the agents are detected with the report environment and platform', async () => {
    const dir = await bin([]);
    const seen: { id: AgentCli; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform }[] = [];
    await dependencyReport({
      platform: 'darwin',
      env: { PATH: dir, MARK: 'x' },
      run: fakeRunner({}).run,
      detectAgent: async (id, opts) => {
        seen.push({ id, env: opts.env, platform: opts.platform });
        return { id, found: false };
      },
    });
    expect(seen.map((s) => s.id)).toEqual(['claude', 'codex', 'opencode']);
    expect(seen.every((s) => s.env?.MARK === 'x' && s.platform === 'darwin')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// real processes
// ---------------------------------------------------------------------------

/** A fake program (POSIX sh, or a .cmd on Windows) in `dir`. */
async function fakeProgram(dir: string, name: string, body: { posix: string; win: string }): Promise<string> {
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, WIN ? `${name}.cmd` : name);
  await fsp.writeFile(file, WIN ? `@echo off\r\n${body.win}\r\n` : `#!/bin/sh\n${body.posix}\n`, { mode: 0o755 });
  return file;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('runProbe and the report with real processes', () => {
  it('reads stdout and the exit code of a program in a folder with spaces, unicode, % and &; stderr is not stdout', async () => {
    const dir = path.join(await tmp(), 'tools ✨ 100% & co');
    const file = await fakeProgram(dir, 'git', { posix: 'echo "git version 2.44.0"; echo noise >&2; exit 0', win: 'echo git version 2.44.0\r\necho noise 1>&2\r\nexit /b 0' });
    const out = await runProbe(file, ['--version'], { env: process.env, timeoutMs: 30_000 });
    expect(out).toMatchObject({ code: 0, timedOut: false });
    expect(out.stdout.trim()).toBe('git version 2.44.0');
    const failing = await fakeProgram(dir, 'fail', { posix: 'exit 3', win: 'exit /b 3' });
    expect(await runProbe(failing, [], { env: process.env, timeoutMs: 30_000 })).toMatchObject({ code: 3, timedOut: false });
  });

  it('a program that cannot be started → an error, never a throw', async () => {
    const out = await runProbe(path.join(await tmp(), 'no such program'), [], { env: process.env, timeoutMs: 30_000 });
    expect(out.code).toBeNull();
    expect(out.error).toBeTruthy();
  });

  it('a hang is killed at the injected limit, with its child; nothing is left behind', async () => {
    const dir = path.join(await tmp(), 'hang');
    const pidFile = path.join(dir, 'pid.txt');
    const js = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`;
    const file = await fakeProgram(dir, 'python3', {
      posix: `'${process.execPath}' -e "${js.replace(/"/g, '\\"')}"`,
      win: `"${process.execPath}" -e "${js.replace(/"/g, '\\"')}"`,
    });
    // the limit fires only after the grandchild wrote its pid (an order, not a duration)
    const out = await runProbe(file, ['-S', '-c', PYTHON_PROBE], { env: process.env, timeoutMs: 300_000, killWhen: async () => { while (!fs.existsSync(pidFile) || fs.readFileSync(pidFile, 'utf8') === '') await new Promise((r) => setTimeout(r, 20)); } });
    expect(out.timedOut).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    try {
      for (let i = 0; i < 200 && alive(pid); i++) await new Promise((r) => setTimeout(r, 25));
      expect(alive(pid)).toBe(false);
    } finally {
      if (alive(pid)) process.kill(pid);
    }
  });

  it('a probe that exits but leaves a background child holding its stdout: the answer still comes; POSIX kills that child (its process group), Windows leaves it (no group: pids may be reused)', async () => {
    const dir = path.join(await tmp(), 'leaver');
    const pidFile = path.join(dir, 'pid.txt');
    const js = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`;
    const file = await fakeProgram(dir, 'git', {
      posix: `'${process.execPath}' -e "${js.replace(/"/g, '\\"')}" &\nwhile [ ! -s '${pidFile}' ]; do sleep 0.02; done\necho "git version 2.44.0"`,
      win: `start /b "" "${process.execPath}" -e "${js.replace(/"/g, '\\"')}"\r\n:wait\r\nif not exist "${pidFile}" goto wait\r\necho git version 2.44.0`,
    });
    const out = await runProbe(file, ['--version'], { env: process.env, timeoutMs: 300_000 });
    expect(out).toMatchObject({ code: 0, timedOut: false });
    expect(out.stdout.trim()).toBe('git version 2.44.0');
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    try {
      if (WIN) return;
      for (let i = 0; i < 200 && alive(pid); i++) await new Promise((r) => setTimeout(r, 25));
      expect(alive(pid)).toBe(false);
    } finally {
      if (alive(pid)) process.kill(pid); // never leave it behind, also when the check fails
    }
  });

  // the counterpart on every OS: 'Windows rules (on every OS): … without Git Bash the row is missing …' (injected lookup)
  it.skipIf(!WIN)(
    `(real Windows only${WIN ? '' : ' — skipped: this is not Windows'}) the real Git for Windows: git answers and the default findGitBash finds its bash.exe`,
    async () => {
      const r = await dependencyReport({ env: process.env });
      expect(rowOf(r, 'git')).toMatchObject({ status: 'ok' });
      expect(rowOf(r, 'git').problem).toBeUndefined();
    },
  );

  it('the whole report against fake programs on a temp PATH, the real detectAgent through HALUGRAPH_AGENT_PATH', async () => {
    const base = await tmp();
    const tools = path.join(base, 'tools dir');
    const agents = path.join(base, 'agents dir');
    await fakeProgram(tools, 'git', { posix: 'echo "git version 2.44.0"', win: 'echo git version 2.44.0' });
    await fakeProgram(tools, 'python3', { posix: 'echo "3.7.9"; exit 1', win: 'echo 3.7.9\r\nexit /b 1' });
    await fakeProgram(tools, 'python', { posix: 'printf "3.12.4"', win: 'echo 3.12.4' });
    await fakeProgram(agents, 'claude', { posix: 'echo "2.1.76 (Claude Code)"', win: 'echo 2.1.76 (Claude Code)' });
    await fakeProgram(agents, 'codex', { posix: 'echo "codex-cli 0.159.3"', win: 'echo codex-cli 0.159.3' });
    const env: NodeJS.ProcessEnv = { PATH: tools, HALUGRAPH_AGENT_PATH: agents, HOME: base, USERPROFILE: base, ...(WIN ? { PATHEXT: '.COM;.EXE;.BAT;.CMD', SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec } : {}) };
    const r = await dependencyReport({ env, nodeVersion: '22.20.0', ...(WIN ? { gitBash: () => 'C:\\Git\\bin\\bash.exe' } : {}) });
    expect(rowOf(r, 'git')).toMatchObject({ status: 'ok', found: '2.44.0' });
    expect(rowOf(r, 'python')).toMatchObject({ status: 'ok', found: '3.12.4' });
    expect(rowOf(r, 'agent')).toMatchObject({ status: 'ok', found: 'Claude Code 2.1.76, Codex 0.159.3' });
    expect(r.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// formatReport
// ---------------------------------------------------------------------------

/** The report block of spec §14.2 (the code block after "prints the report:"). */
function specReportBlock(): string {
  const at = SPEC.indexOf('**`halugraph check [--json]`** prints the report:');
  expect(at).toBeGreaterThan(0);
  const m = /```\n([\s\S]*?)\n```/.exec(SPEC.slice(at));
  return m![1];
}

function report(rows: DependencyRow[], osName: DependencyReport['os'] = 'linux'): DependencyReport {
  return { rows, ok: rows.filter((r) => r.required).every((r) => r.status === 'ok'), os: osName, checkedAt: '2026-10-03T12:00:00.000Z' };
}

describe('formatReport (spec §14.2)', () => {
  it('equals the spec example byte for byte (installed, updates automatic)', async () => {
    const { dependencyRow } = await import('../../shared/desktop');
    const r = report([
      dependencyRow('node', 'linux', { status: 'ok', found: '22.20.0' }),
      dependencyRow('git', 'linux', { status: 'ok', found: '2.44.0' }),
      dependencyRow('python', 'linux', { status: 'missing' }),
      dependencyRow('agent', 'linux', { status: 'ok', found: 'Claude Code 2.1.76' }),
    ]);
    const text = formatReport(r, { release: '0.1.0-1a4dd61', appDir: '/x', install: { base: '/home/ada/.local/share/halugraph', autoUpdate: true } });
    expect(text).toBe(specReportBlock());
  });

  it('the first line: updates off; not installed (names <app>); no final newline (io.out adds it)', async () => {
    const { dependencyRow } = await import('../../shared/desktop');
    const r = report([dependencyRow('agent', 'windows', { status: 'missing' })], 'windows');
    const off = formatReport(r, { release: '0.2.0-abcdef0', appDir: 'C:\\x', install: { base: 'C:\\Users\\Ada\\AppData\\Local\\Programs\\halugraph', autoUpdate: false } });
    expect(off.split('\n')[0]).toBe('halugraph 0.2.0-abcdef0 — installed in C:\\Users\\Ada\\AppData\\Local\\Programs\\halugraph (updates off)');
    const checkout = formatReport(r, { release: '0.2.0-abcdef0', appDir: '/home/ada/src/halugraph', install: null });
    const lines = checkout.split('\n');
    expect(lines[0]).toBe('halugraph 0.2.0-abcdef0 — from /home/ada/src/halugraph (not installed with the installer; no automatic updates)');
    expect(lines[1]).toBe(
      '  MISSING  an AI agent              none found — Claude Code https://code.claude.com/docs/en/setup, Codex https://developers.openai.com/codex/cli or OpenCode https://opencode.ai/docs/',
    );
    expect(lines[lines.length - 1]).toBe(DESKTOP_TEXT.reportFooter);
    expect(checkout.endsWith('\n')).toBe(false);
  });

  it('old and problem rows', async () => {
    const { dependencyRow } = await import('../../shared/desktop');
    const r = report(
      [
        dependencyRow('node', 'windows', { status: 'old', found: '20.11.1' }),
        dependencyRow('git', 'windows', { status: 'missing', found: '2.51.0.windows.1', problem: DESKTOP_TEXT.gitBashMissing }),
        dependencyRow('python', 'windows', { status: 'old', found: '3.7.9' }),
      ],
      'windows',
    );
    const lines = formatReport(r, { release: 'R-1', appDir: 'C:\\a', install: null }).split('\n');
    expect(lines.slice(1, 4)).toEqual([
      '  TOO OLD  Node.js 22 or newer      20.11.1 is too old — https://nodejs.org/en/download',
      '  MISSING  Git                      Git Bash not found — install Git for Windows: https://git-scm.com/downloads/win',
      '  TOO OLD  Python 3.8 or newer      3.7.9 is too old — https://www.python.org/downloads/windows/',
    ]);
  });
});
