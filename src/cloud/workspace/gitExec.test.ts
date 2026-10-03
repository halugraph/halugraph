import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { removeTree } from '../../server/testSpawn';
import { CAPPED_ADDRESS_SPACE_KIB, cappedGit, gitEnv, gitErrorLine, gitObjectProblem, runGit } from './gitExec';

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
  it('gitObjectProblem names the object check that failed, whatever line git ends with (git 2.43 and 2.53), at most 300 characters', () => {
    const sha = '46150c732339915d6679d5b5fd744ed53912b148';
    const why = 'badDateOverflow: invalid author/committer line - date causes integer overflow';
    // git 2.53 refuses the bundle while it clones it (transfer.fsckObjects): its last line says nothing
    const clone253 = `error: object ${sha}: ${why}\nfatal: fsck error in packed object\nerror: index-pack died\nfatal: remote transport reported error\n`;
    expect(gitObjectProblem(clone253)).toBe(`error: object ${sha}: ${why}`);
    expect(gitErrorLine(clone253)).toBe('fatal: remote transport reported error');
    // git 2.53 over a pack transport; git 2.43 over a pack transport (the template clone's text)
    expect(gitObjectProblem(`error: object ${sha}: ${why}\nfatal: fsck error in packed object\nfatal: fetch-pack: invalid index-pack output\n`)).toBe(`error: object ${sha}: ${why}`);
    expect(gitObjectProblem('error: object 1234: badTimezone: invalid author/committer line - bad time zone\nfatal: fsck error in packed object\nfatal: index-pack failed\n')).toBe('error: object 1234: badTimezone: invalid author/committer line - bad time zone');
    // git fsck --strict (git 2.43 clones a bundle unchecked, fsck finds it after): the first problem
    expect(gitObjectProblem(`error in commit ${sha}: ${why}\nerror in tree ${'a'.repeat(64)}: zeroPaddedFilemode: contains zero-padded file modes\n`)).toBe(`error in commit ${sha}: ${why}`);
    // a warning does not fail anything; a failure that is no object check → null (the caller keeps gitErrorLine)
    expect(gitObjectProblem(`warning: object ${sha}: missingSpaceBeforeDate: invalid author/committer line\nfatal: remote transport reported error\n`)).toBeNull();
    expect(gitObjectProblem('fatal: remote transport reported error\n')).toBeNull();
    expect(gitObjectProblem("fatal: unable to access 'https://x/': Could not resolve host: x\n")).toBeNull();
    expect(gitObjectProblem('error: object file .git/objects/ab/cdef is empty\nfatal: loose object abcdef is corrupt\n')).toBeNull();
    expect(gitObjectProblem('')).toBeNull();
    expect(gitObjectProblem(`  error: object ${sha}: ${why} ${'x'.repeat(1000)}\r\n`)).toHaveLength(300);
  });
});

describe.skipIf(process.platform !== 'linux')('(M7, zip) cappedGit — Linux only: /proc and ulimit (cloud mode is Linux-only, spec §13)', () => {
  it('runs git under the address-space limit and as the OOM killer\'s first pick, with the clean environment and the safety configuration', async () => {
    const fake = path.join(dir, 'fake git');
    await fsp.writeFile(fake, '#!/bin/sh\necho "oom=$(cat /proc/self/oom_score_adj)"\necho "as=$(ulimit -v)"\necho "home=$HOME"\necho "global=$GIT_CONFIG_GLOBAL nosystem=$GIT_CONFIG_NOSYSTEM"\necho "dir=${GIT_DIR-unset}"\nfor a in "$@"; do echo "arg=$a"; done\n', { mode: 0o755 });
    const r = await cappedGit(['status', 'a b'], { cwd: dir, env: { PATH: process.env.PATH, HOME: '/home/someone', GIT_DIR: '/x', GIT_CONFIG_GLOBAL: '/home/someone/.gitconfig' }, gitBinary: fake, addressSpaceKiB: 1_048_576 });
    expect(r.code).toBe(0);
    const lines = r.stdout.trim().split('\n');
    expect(lines.slice(0, 5)).toEqual(['oom=1000', 'as=1048576', 'home=/nonexistent', 'global=/dev/null nosystem=1', 'dir=unset']);
    const args = lines.filter((l) => l.startsWith('arg=')).map((l) => l.slice(4));
    expect(args.slice(-2)).toEqual(['status', 'a b']);
    for (const pair of ['core.hooksPath=/dev/null', 'core.fsmonitor=false', 'core.packedGitWindowSize=32m', 'core.packedGitLimit=256m', 'core.bigFileThreshold=16m', 'core.deltaBaseCacheLimit=64m', 'pack.threads=1', 'core.protectNTFS=true', 'credential.helper=']) {
      expect(args).toContain(pair);
    }
    expect(r.outOfMemory).toBe(false);
  });
  it('the default limit is 2 GiB of address space', async () => {
    const fake = path.join(dir, 'fake');
    await fsp.writeFile(fake, '#!/bin/sh\nulimit -v\n', { mode: 0o755 });
    expect((await cappedGit([], { cwd: dir, gitBinary: fake })).stdout.trim()).toBe(String(CAPPED_ADDRESS_SPACE_KIB));
    expect(CAPPED_ADDRESS_SPACE_KIB).toBe(2_097_152);
  });
  it('a git that dies by a signal or reports an out-of-memory error is outOfMemory; a timeout or an abort is not', async () => {
    const killer = path.join(dir, 'killer');
    await fsp.writeFile(killer, '#!/bin/sh\nkill -9 $$\n', { mode: 0o755 });
    expect((await cappedGit([], { cwd: dir, gitBinary: killer })).outOfMemory).toBe(true);
    const oom = path.join(dir, 'oom');
    await fsp.writeFile(oom, '#!/bin/sh\necho "fatal: Out of memory, malloc failed (tried to allocate 4294967296 bytes)" >&2\nexit 128\n', { mode: 0o755 });
    expect((await cappedGit([], { cwd: dir, gitBinary: oom })).outOfMemory).toBe(true);
    const slow = path.join(dir, 'slow');
    await fsp.writeFile(slow, '#!/bin/sh\nsleep 5\n', { mode: 0o755 });
    const t = await cappedGit([], { cwd: dir, gitBinary: slow, timeoutMs: 100 });
    expect(t).toMatchObject({ timedOut: true, outOfMemory: false });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    expect(await cappedGit([], { cwd: dir, gitBinary: slow, signal: ac.signal })).toMatchObject({ aborted: true, outOfMemory: false });
  });
  it('a real git within the cap: stdin from a string and from a stream, stdout streamed', async () => {
    expect((await cappedGit(['init', '--quiet', '--template=', 'r'], { cwd: dir })).code).toBe(0);
    const repo = path.join(dir, 'r');
    const h = await cappedGit(['hash-object', '-w', '--stdin'], { cwd: repo, input: 'hello\n' });
    expect(h.stdout.trim()).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
    const chunks: Buffer[] = [];
    const s = await cappedGit(['cat-file', '--batch'], { cwd: repo, input: Readable.from([Buffer.from('ce013625030ba8dba906f756967f9e9ca394464a\n')]), onStdout: (c) => chunks.push(c), maxOutput: 0 });
    expect(s.code).toBe(0);
    expect(s.stdout).toBe('');
    expect(Buffer.concat(chunks).toString()).toBe('ce013625030ba8dba906f756967f9e9ca394464a blob 6\nhello\n\n');
  });
  it('git that needs more than the address space fails as outOfMemory (a 64 MiB cap)', async () => {
    await cappedGit(['init', '--quiet', '--template=', 'm'], { cwd: dir });
    // hash-object of 256 MiB from stdin buffers it in memory: far past 64 MiB of address space
    const big = Readable.from((function* () {
      const chunk = Buffer.alloc(1024 * 1024, 0x61);
      for (let i = 0; i < 256; i++) yield chunk;
    })());
    const r = await cappedGit(['hash-object', '--stdin'], { cwd: path.join(dir, 'm'), input: big, addressSpaceKiB: 65_536 });
    expect(r.code).not.toBe(0);
    expect(r.outOfMemory).toBe(true);
  });
});
