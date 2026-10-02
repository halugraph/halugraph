import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { removeTree } from '../../server/testSpawn';
import { gitEnv, gitErrorLine, runGit } from './gitExec';

let dir: string;
beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg ws gitexec-'));
});
afterEach(async () => {
  await removeTree(dir);
});

describe('gitExec', () => {
  it('gitEnv removes every redirecting variable and disables prompts', () => {
    const env = gitEnv({ PATH: '/bin', GIT_DIR: '/x', GIT_WORK_TREE: '/y', GIT_INDEX_FILE: 'i', GIT_COMMON_DIR: 'c', GIT_OBJECT_DIRECTORY: 'o', GIT_ALTERNATE_OBJECT_DIRECTORIES: 'a', GIT_NAMESPACE: 'n', GIT_PREFIX: 'p' });
    expect(env).toEqual({ PATH: '/bin', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C' });
  });
  it('runGit acts on the given folder even when GIT_DIR points elsewhere', async () => {
    const elsewhere = path.join(dir, 'elsewhere');
    await fsp.mkdir(elsewhere);
    const r = await runGit(['init', '--quiet'], { cwd: dir, env: { ...process.env, GIT_DIR: elsewhere } });
    expect(r.code).toBe(0);
    await expect(fsp.stat(path.join(dir, '.git'))).resolves.toBeTruthy();
    expect(await fsp.readdir(elsewhere)).toEqual([]);
  });
  it.skipIf(process.platform === 'win32')('runGit reports a non-zero exit without throwing, and kills a command that runs too long (its POSIX process group — cloud mode is Linux-only (spec §13))', async () => {
    const bad = await runGit(['rev-parse', '--verify', 'nope'], { cwd: dir });
    expect(bad.code).not.toBe(0);
    // a shell alias that outlives git unless the whole process group is killed
    const marker = path.join(dir, 'survived');
    const slow = await runGit(['-c', `alias.wait=!sleep 1 && touch '${marker}'`, 'wait'], { cwd: dir, timeoutMs: 100 });
    expect(slow.timedOut).toBe(true);
    await new Promise((r) => setTimeout(r, 1300));
    await expect(fsp.stat(marker)).rejects.toThrow(); // the alias's shell died with git
  });
  it.skipIf(process.platform === 'win32')('runGit with a signal: an abort kills git\'s process group and reports aborted (POSIX process groups — cloud mode is Linux-only (spec §13))', async () => {
    const marker = path.join(dir, 'survived');
    const ac = new AbortController();
    const started = runGit(['-c', `alias.wait=!sleep 1 && touch '${marker}'`, 'wait'], { cwd: dir, signal: ac.signal, timeoutMs: 60_000 });
    setTimeout(() => ac.abort(), 100);
    const r = await started;
    expect(r).toMatchObject({ aborted: true, timedOut: false });
    expect(r.code).not.toBe(0);
    await new Promise((res) => setTimeout(res, 1300));
    await expect(fsp.stat(marker)).rejects.toThrow(); // the alias's shell died with git
    // an already aborted signal never starts git
    const before = await runGit(['init', '--quiet', 'never'], { cwd: dir, signal: AbortSignal.abort() });
    expect(before).toEqual({ code: null, stdout: '', stderr: '', timedOut: false, aborted: true });
    await expect(fsp.stat(path.join(dir, 'never'))).rejects.toThrow();
    // without a signal (every existing caller) nothing changes: aborted is false
    expect((await runGit(['--version'], { cwd: dir })).aborted).toBe(false);
  });
  it('gitErrorLine keeps the last line, at most 300 characters', () => {
    expect(gitErrorLine('hint: a\nfatal: the real problem\n\n')).toBe('fatal: the real problem');
    expect(gitErrorLine('')).toBe('git failed');
    expect(gitErrorLine('x'.repeat(1000))).toHaveLength(300);
  });
});
