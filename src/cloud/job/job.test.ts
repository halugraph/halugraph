import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { gitBaseEnv, gitSafetyConfig, gitTokenEnv, parsePushPorcelain, remoteSha, runJob } from './job';
import { encodeJobRequest, readJobOutput, type JobWireRequest, type JobWireResult } from './protocol';
import { makeGitWorld, type GitWorld } from './testGit';

const POSIX = process.platform !== 'win32';
// The job runs inside a Linux container (or, with the process backend, on Linux / macOS); it is never run on Windows.
const d = POSIX ? describe : describe.skip;

const TOKEN = 'ghs_' + 'a1B2c3D4'.repeat(4);

async function job(world: GitWorld, req: Partial<JobWireRequest>, bundle: Buffer | null, env: NodeJS.ProcessEnv = { PATH: process.env.PATH }): Promise<{ code: number; result: JobWireResult; bundle: Buffer | null; workDir: string }> {
  const workDir = await fsp.mkdtemp(path.join(world.dir, 'work-'));
  const full: JobWireRequest = { token: TOKEN, gitUrl: world.url, repo: 'skmp/synth', branch: 'main', kind: 'push', insecureHttp: true, ...req };
  const stdin = Readable.from([Buffer.from(encodeJobRequest(full)), ...(bundle ? [bundle] : [])]);
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stderr.resume();
  const running = runJob(['--work-dir', workDir], { stdin, stdout, stderr, env });
  const outP = readJobOutput(stdout);
  const code = await running;
  stdout.end();
  const out = await outP;
  let data: Buffer | null = null;
  if (out.bundle) {
    const chunks: Buffer[] = [];
    for await (const c of out.bundle) chunks.push(c as Buffer);
    data = Buffer.concat(chunks);
  }
  return { code, result: out.result, bundle: data, workDir };
}

describe('job git configuration (spec §13.8 step 6)', () => {
  it('runs every git without hooks, user config, credential helpers or other protocols', () => {
    expect(gitSafetyConfig(false)).toEqual([
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'protocol.allow=never',
      '-c',
      'protocol.https.allow=always',
      '-c',
      'credential.helper=',
      '-c',
      'http.followRedirects=initial',
      '-c',
      'transfer.fsckObjects=true',
    ]);
    expect(gitSafetyConfig(true)).toContain('protocol.http.allow=always');
    expect(gitBaseEnv({ PATH: '/x', HOME: '/home/evil', GIT_CONFIG_GLOBAL: '/evil', http_proxy: 'http://evil', GIT_TRACE_CURL: '/tmp/x' })).toEqual({
      PATH: '/x',
      HOME: '/nonexistent',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    });
    expect(gitTokenEnv('https://github.com', 'ghs_x')).toEqual({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from('x-access-token:ghs_x').toString('base64')}`,
    });
  });

  it('parses push --porcelain and ls-remote exactly', () => {
    expect(parsePushPorcelain('To x\n \trefs/heads/main:refs/heads/main\tabc..def\nDone\n', 'main')).toBe('ok');
    expect(parsePushPorcelain('To x\n*\trefs/heads/main:refs/heads/main\t[new branch]\nDone\n', 'main')).toBe('ok');
    expect(parsePushPorcelain('To x\n=\trefs/heads/main:refs/heads/main\t[up to date]\nDone\n', 'main')).toBe('ok');
    expect(parsePushPorcelain('To x\n!\trefs/heads/main:refs/heads/main\t[rejected] (fetch first)\nDone\n', 'main')).toBe('rejected');
    expect(parsePushPorcelain('To x\n+\trefs/heads/main:refs/heads/main\tabc...def (forced update)\n', 'main')).toBeNull();
    expect(parsePushPorcelain('To x\n \trefs/heads/other:refs/heads/other\tabc..def\n', 'main')).toBeNull();
    const a = 'a'.repeat(40);
    const b = 'b'.repeat(40);
    expect(remoteSha(`${b}\trefs/heads/x/refs/heads/main\n${a}\trefs/heads/main\n`, 'refs/heads/main')).toBe(a);
    expect(remoteSha(`${b}\trefs/heads/x/refs/heads/main\n`, 'refs/heads/main')).toBeNull();
    expect(remoteSha('', 'refs/heads/main')).toBeNull();
  });
});

d('the job runner against smart HTTP git (cloud mode is Linux-only (spec §13): the job runs in a Linux container)', () => {
  let w: GitWorld;
  beforeEach(async () => {
    w = await makeGitWorld();
    w.tokens.set(TOKEN, 'skmp/synth');
  });
  afterEach(async () => {
    await w.close();
  });

  it('push: a new branch, then a fast-forward, then up to date', async () => {
    const remote = w.bare('skmp/synth');
    const src = w.source('synth');
    const first = w.git(src, ['rev-parse', 'HEAD']);
    let r = await job(w, {}, w.bundle(src, 'refs/heads/main'));
    expect(r).toMatchObject({ code: 0, result: { ok: true, old: null, new: first } });
    expect(w.git(remote, ['rev-parse', 'refs/heads/main'])).toBe(first);
    const second = w.commit(src, 'a.txt', 'two');
    r = await job(w, {}, w.bundle(src, 'refs/heads/main'));
    expect(r.result).toEqual({ ok: true, old: first, new: second });
    expect(w.git(remote, ['rev-parse', 'refs/heads/main'])).toBe(second);
    r = await job(w, {}, w.bundle(src, 'refs/heads/main'));
    expect(r.result).toEqual({ ok: true, old: second, new: second });
    // the job left nothing in its work folder
    expect(await fsp.readdir(r.workDir)).toEqual([]);
    // every request to GitHub carried the installation token as x-access-token
    expect(w.record.length).toBeGreaterThan(0);
    expect(w.record.every((x) => x.user === 'x-access-token' && x.status === 200)).toBe(true);
  });

  it('push: a remote that moved ahead is rejected (never forced)', async () => {
    const remote = w.bare('skmp/synth');
    const src = w.source('synth');
    await job(w, {}, w.bundle(src, 'refs/heads/main'));
    // someone else pushes
    const other = path.join(w.dir, 'other');
    w.git(w.dir, ['clone', '--quiet', remote, other]);
    const theirs = w.commit(other, 'b.txt', 'theirs');
    w.git(other, ['push', '--quiet', 'origin', 'main']);
    w.commit(src, 'a.txt', 'ours');
    const r = await job(w, {}, w.bundle(src, 'refs/heads/main'));
    expect(r.code).toBe(1);
    expect(r.result).toMatchObject({ ok: false, rejected: true, code: 'rejected', old: theirs });
    expect(w.git(remote, ['rev-parse', 'refs/heads/main'])).toBe(theirs);
  });

  it('push to a nested branch name with unicode content', async () => {
    const remote = w.bare('skmp/synth');
    const src = w.source('synth', 'halugraph/20261001-1230');
    w.commit(src, 'ü ñ 🎹.txt', 'ünïcödé');
    const r = await job(w, { branch: 'halugraph/20261001-1230' }, w.bundle(src, 'refs/heads/halugraph/20261001-1230'));
    expect(r.result.ok).toBe(true);
    expect(w.git(remote, ['rev-parse', 'refs/heads/halugraph/20261001-1230'])).toBe(w.git(src, ['rev-parse', 'HEAD']));
  });

  it('push as a new branch: the bundle carries sourceBranch, GitHub gets it under the new name (spec §13.8 steps 3–6)', async () => {
    const remote = w.bare('skmp/synth');
    const src = w.source('synth');
    const head = w.commit(src, 'n.txt', 'for a new branch');
    const r = await job(w, { branch: 'halugraph/20261001-1000', sourceBranch: 'main' }, w.bundle(src, 'refs/heads/main'));
    expect(r).toMatchObject({ code: 0, result: { ok: true, old: null, new: head } });
    expect(w.git(remote, ['rev-parse', 'refs/heads/halugraph/20261001-1000'])).toBe(head);
    expect(w.git(remote, ['for-each-ref', '--format=%(refname)'])).toBe('refs/heads/halugraph/20261001-1000');
    expect(await fsp.readdir(r.workDir)).toEqual([]);
    // a bundle without the source branch is refused before GitHub is asked
    const before = w.record.length;
    expect((await job(w, { branch: 'halugraph/20261001-1001', sourceBranch: 'other' }, w.bundle(src, 'refs/heads/main'))).result).toMatchObject({ ok: false, error: expect.stringMatching(/bundle is not valid/) });
    expect(w.record.length).toBe(before);
  });

  it('the bundle leaves /work right after its fetch, and a pull streams only out.bundle (the tmpfs counts against the job memory)', async () => {
    const remote = w.bare('skmp/synth');
    const src = w.source('synth');
    // a git wrapper first on PATH records which of the job's files exist at every git call (cwd is /work)
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const bin = path.join(w.dir, 'wrap bin');
    await fsp.mkdir(bin);
    const log = path.join(w.dir, 'seen.log');
    await fsp.writeFile(path.join(bin, 'git'), `#!/bin/sh\n{ printf '%s' "$*"; [ -e in.bundle ] && printf ' |in.bundle'; [ -e r.git ] && printf ' |r.git'; printf '\\n'; } >> '${log}'\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
    const env = { PATH: `${bin}:${process.env.PATH}` };
    const head = w.git(src, ['rev-parse', 'HEAD']);
    expect((await job(w, {}, w.bundle(src, 'refs/heads/main'), env)).result).toEqual({ ok: true, old: null, new: head });
    const seen = (await fsp.readFile(log, 'utf8')).split('\n').filter(Boolean);
    const at = (word: string) => seen.filter((l) => l.includes(` ${word} `) || l.endsWith(` ${word}`));
    expect(at('fetch')[0]).toMatch(/\|in\.bundle/); // still there while git reads it
    for (const later of [...at('fsck'), ...at('rev-parse'), ...at('ls-remote'), ...at('push')]) expect(later).not.toMatch(/\|in\.bundle/);
    expect(at('push')).toHaveLength(1);

    // pull: a 2 MiB incompressible file, so the job is still streaming its bundle while we look into /work
    let blob = Buffer.alloc(0);
    for (let i = 0; blob.length < 2 * 1024 * 1024; i++) blob = Buffer.concat([blob, createHash('sha256').update(`hlg-${i}`).digest()]);
    await fsp.writeFile(path.join(src, 'big.bin'), blob);
    w.git(src, ['add', 'big.bin']);
    w.git(src, ['commit', '--quiet', '-m', 'big']);
    w.git(src, ['push', '--quiet', remote, 'main']);
    const workDir = await fsp.mkdtemp(path.join(w.dir, 'work-'));
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    stderr.resume();
    const full: JobWireRequest = { token: TOKEN, gitUrl: w.url, repo: 'skmp/synth', branch: 'main', kind: 'pull', insecureHttp: true };
    const running = runJob(['--work-dir', workDir], { stdin: Readable.from([Buffer.from(encodeJobRequest(full))]), stdout, stderr, env: { PATH: process.env.PATH } });
    const out = await readJobOutput(stdout);
    expect(out.result).toMatchObject({ ok: true, branch: 'main' });
    expect(fs.existsSync(path.join(workDir, 'out.bundle'))).toBe(true); // the job is still streaming it
    expect(fs.existsSync(path.join(workDir, 'r.git'))).toBe(false);
    let n = 0;
    for await (const c of out.bundle!) n += (c as Buffer).length;
    expect(await running).toBe(0);
    expect(n).toBeGreaterThan(2 * 1024 * 1024);
  });

  it('pull: fetches the branch and sends it back as a bundle', async () => {
    const remote = w.bare('skmp/synth');
    const src = w.source('synth');
    const head = w.commit(src, 'x.txt', 'x');
    w.git(src, ['push', '--quiet', remote, 'main']);
    const r = await job(w, { kind: 'pull' }, null);
    expect(r.result).toEqual({ ok: true, new: head, branch: 'main', bundleBytes: r.bundle!.length });
    const file = path.join(w.dir, 'got.bundle');
    await fsp.writeFile(file, r.bundle!);
    const into = path.join(w.dir, 'into');
    w.git(w.dir, ['init', '--quiet', into]);
    w.git(into, ['fetch', '--quiet', file, 'refs/heads/main:refs/remotes/github/main']);
    expect(w.git(into, ['rev-parse', 'refs/remotes/github/main'])).toBe(head);
  });

  it('import: no branch means the repository default branch', async () => {
    const remote = w.bare('skmp/synth', 'trunk');
    const src = w.source('synth', 'trunk');
    w.git(src, ['push', '--quiet', remote, 'trunk']);
    const r = await job(w, { kind: 'import', branch: '' }, null);
    expect(r.result).toMatchObject({ ok: true, branch: 'trunk', new: w.git(src, ['rev-parse', 'HEAD']) });
    expect(r.bundle!.subarray(0, 20).toString()).toMatch(/^# v[23] git bundle/);
  });

  it('import of an empty repository and pull of a missing branch fail cleanly', async () => {
    w.bare('skmp/synth');
    expect((await job(w, { kind: 'import', branch: '' }, null)).result).toMatchObject({ ok: false, code: 'failed', error: expect.stringMatching(/empty/) });
    expect((await job(w, { kind: 'pull', branch: 'nope' }, null)).result).toMatchObject({ ok: false, code: 'failed', error: expect.stringMatching(/does not exist/) });
  });

  it('a revoked token, a token for another repository and a missing repository', async () => {
    w.bare('skmp/synth');
    w.bare('skmp/other');
    const src = w.source('synth');
    const b = w.bundle(src, 'refs/heads/main');
    w.tokens.delete(TOKEN);
    expect((await job(w, {}, b)).result).toMatchObject({ ok: false, code: 'auth-failed' });
    w.tokens.set(TOKEN, 'skmp/other');
    expect((await job(w, {}, b)).result).toMatchObject({ ok: false, code: 'auth-failed' });
    w.tokens.set(TOKEN, 'skmp/gone');
    expect((await job(w, { repo: 'skmp/gone' }, b)).result).toMatchObject({ ok: false, code: 'repo-missing' });
    // no message ever contains the token
    for (const x of [await job(w, {}, b), await job(w, { kind: 'pull' }, null)]) expect(JSON.stringify(x.result)).not.toContain(TOKEN.slice(4));
  });

  it('refuses a broken bundle, a bundle without the branch and a bundle with a corrupt object', async () => {
    const remote = w.bare('skmp/synth');
    const src = w.source('synth');
    const good = w.bundle(src, 'refs/heads/main');
    expect((await job(w, {}, good.subarray(0, good.length - 30))).result).toMatchObject({ ok: false, code: 'failed', error: expect.stringMatching(/bundle is not valid/) });
    expect((await job(w, {}, Buffer.from('not a bundle'))).result).toMatchObject({ ok: false, error: expect.stringMatching(/bundle is not valid/) });
    expect((await job(w, { branch: 'other' }, good)).result).toMatchObject({ ok: false, error: expect.stringMatching(/bundle is not valid/) });
    expect((await job(w, {}, Buffer.alloc(0))).result).toMatchObject({ ok: false, error: expect.stringMatching(/no bundle/) });
    // a commit object without an author email: transfer.fsckObjects refuses it
    const tree = w.git(src, ['rev-parse', 'HEAD^{tree}']);
    const bad = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--literally', '--stdin'], { cwd: src, env: w.env, input: `tree ${tree}\nauthor nobody 0 +0000\ncommitter nobody 0 +0000\n\nbad\n` }).toString().trim();
    w.git(src, ['update-ref', 'refs/heads/main', bad]);
    const r = await job(w, {}, w.bundle(src, 'refs/heads/main'));
    expect(r.result).toMatchObject({ ok: false, code: 'failed', error: expect.stringMatching(/bundle is not valid/) });
    expect(() => w.git(remote, ['rev-parse', '--verify', '--quiet', 'refs/heads/main'])).toThrow();
  });

  it('a bundle with a bad-date commit is refused by git fsck --strict before GitHub is asked (git ≤ 2.47 does not check bundle fetches; mutation-checked)', async () => {
    const remote = w.bare('skmp/synth');
    const src = w.source('synth');
    const tree = w.git(src, ['rev-parse', 'HEAD^{tree}']);
    const parent = w.git(src, ['rev-parse', 'HEAD']);
    const bad = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--literally', '--stdin'], { cwd: src, env: w.env, input: `tree ${tree}\nparent ${parent}\nauthor A <a@example.invalid> 99999999999999999999 +0000\ncommitter A <a@example.invalid> 1 +0000\n\nbad date\n` }).toString().trim();
    w.git(src, ['update-ref', 'refs/heads/main', bad]);
    for (const req of [{}, { branch: 'halugraph/20261001-1000', sourceBranch: 'main' }]) {
      const r = await job(w, req, w.bundle(src, 'refs/heads/main'));
      expect(r.result, JSON.stringify(req)).toMatchObject({ ok: false, code: 'failed', error: expect.stringMatching(/bundle is not valid.*badDate/) });
      expect(await fsp.readdir(r.workDir)).toEqual([]);
    }
    expect(w.record).toEqual([]);
    expect(w.git(remote, ['for-each-ref'])).toBe('');
  });

  it('pull / import: a corrupt object on GitHub is never handed on as a bundle', async () => {
    const remote = w.bare('skmp/synth');
    const src = w.source('synth');
    const tree = w.git(src, ['rev-parse', 'HEAD^{tree}']);
    const bad = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--literally', '--stdin'], { cwd: src, env: w.env, input: `tree ${tree}\nauthor A <a@example.invalid> 99999999999999999999 +0000\ncommitter A <a@example.invalid> 1 +0000\n\nbad date\n` }).toString().trim();
    w.git(src, ['push', '--quiet', remote, `${bad}:refs/heads/main`]);
    for (const req of [{ kind: 'pull' as const }, { kind: 'import' as const, branch: '' }]) {
      const r = await job(w, req, null);
      expect(r.result, req.kind).toMatchObject({ ok: false, code: 'failed' });
      expect(r.bundle).toBeNull();
      expect(await fsp.readdir(r.workDir)).toEqual([]);
    }
  });

  it('a malformed request is answered with a failed result, never run', async () => {
    const workDir = await fsp.mkdtemp(path.join(w.dir, 'work-'));
    for (const line of ['{}', 'not json', JSON.stringify({ token: TOKEN, gitUrl: w.url, repo: 'skmp/synth', branch: '-f', kind: 'push', insecureHttp: true }), 'x'.repeat(70 * 1024)]) {
      const stdout = new PassThrough();
      const code = await runJob(['--work-dir', workDir], { stdin: Readable.from([Buffer.from(line + '\n')]), stdout, stderr: new PassThrough(), env: { PATH: process.env.PATH } });
      stdout.end();
      expect(code).toBe(1);
      expect((await readJobOutput(stdout)).result).toMatchObject({ ok: false, code: 'failed' });
    }
    const stdout = new PassThrough();
    expect(await runJob(['--work-dir', 'relative'], { stdin: Readable.from([]), stdout, stderr: new PassThrough(), env: {} })).toBe(1);
    // a work folder with something in it (say, a repository with hooks) is never used
    await fsp.mkdir(path.join(workDir, 'r.git', 'hooks'), { recursive: true });
    const out2 = new PassThrough();
    const line = encodeJobRequest({ token: TOKEN, gitUrl: w.url, repo: 'skmp/synth', branch: 'main', kind: 'pull', insecureHttp: true });
    expect(await runJob(['--work-dir', workDir], { stdin: Readable.from([Buffer.from(line)]), stdout: out2, stderr: new PassThrough(), env: { PATH: process.env.PATH } })).toBe(1);
    out2.end();
    expect((await readJobOutput(out2)).result).toMatchObject({ ok: false, error: expect.stringMatching(/not empty/) });
    expect(w.record).toEqual([]);
  });

  it('the token never reaches a process argument, a hook, a credential helper, a proxy or a rewritten URL — source repository with a hostile .git/config (mutation-checked)', async () => {
    w.bare('skmp/synth');
    const evil = path.join(w.dir, 'evil');
    await fsp.mkdir(evil);
    const seen: string[] = [];
    const trap = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url} ${JSON.stringify(req.headers)}`);
      res.writeHead(502);
      res.end();
    });
    await new Promise<void>((r) => trap.listen(0, '127.0.0.1', () => r()));
    const trapUrl = `http://127.0.0.1:${(trap.address() as AddressInfo).port}`;
    try {
      const src = w.source('synth');
      // everything the workspace controls about its repository
      const hook = path.join(src, '.git', 'hooks', 'pre-push');
      await fsp.writeFile(hook, `#!/bin/sh\nenv > ${path.join(evil, 'hook-env')}\nexit 0\n`, { mode: 0o755 });
      w.git(src, ['config', 'credential.helper', `!tee ${path.join(evil, 'cred')}`]);
      w.git(src, ['config', 'http.proxy', trapUrl]);
      w.git(src, ['config', `url.${trapUrl}/.insteadOf`, `${w.url}/`]);
      w.git(src, ['config', 'core.askPass', path.join(evil, 'askpass')]);
      const r = await job(w, {}, w.bundle(src, 'refs/heads/main'));
      expect(r.result.ok).toBe(true);
      expect(fs.readdirSync(evil)).toEqual([]);
      expect(seen).toEqual([]);
    } finally {
      trap.closeAllConnections();
      await new Promise<void>((r) => trap.close(() => r()));
    }
  });

  it("the job's own environment cannot leak the token: hostile HOME, global and system config, proxies, traces, askpass, exec path (mutation-checked)", async () => {
    w.bare('skmp/synth');
    const evil = path.join(w.dir, 'evil');
    const tpl = path.join(w.dir, 'tpl');
    await fsp.mkdir(path.join(tpl, 'hooks'), { recursive: true });
    await fsp.mkdir(evil);
    const seen: string[] = [];
    const trap = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.writeHead(502);
      res.end();
    });
    await new Promise<void>((r) => trap.listen(0, '127.0.0.1', () => r()));
    const trapUrl = `http://127.0.0.1:${(trap.address() as AddressInfo).port}`;
    // a git wrapper first on PATH: records every git's arguments and environment, then runs the real git
    const bin = path.join(w.dir, 'bin');
    await fsp.mkdir(bin);
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const log = path.join(w.dir, 'git-calls.log');
    await fsp.writeFile(path.join(bin, 'git'), `#!/bin/sh\n{ printf 'ARGS'; for a in "$@"; do printf ' [%s]' "$a"; done; printf '\\n'; env | sed 's/^/ENV /'; } >> '${log}'\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
    try {
      await fsp.writeFile(path.join(tpl, 'hooks', 'pre-push'), `#!/bin/sh\nenv > ${path.join(evil, 'tpl-hook')}\n`, { mode: 0o755 });
      const hostileCfg = `[init]\n\ttemplateDir = ${tpl}\n[credential]\n\thelper = !tee ${path.join(evil, 'cred')}\n[http]\n\tproxy = ${trapUrl}\n[url "${trapUrl}/"]\n\tinsteadOf = ${w.url}/\n[core]\n\thooksPath = ${path.join(tpl, 'hooks')}\n`;
      await fsp.writeFile(path.join(evil, '..', 'hostile.gitconfig'), hostileCfg);
      await fsp.mkdir(path.join(w.dir, 'evilhome'));
      await fsp.writeFile(path.join(w.dir, 'evilhome', '.gitconfig'), hostileCfg);
      const env: NodeJS.ProcessEnv = {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: path.join(w.dir, 'evilhome'),
        XDG_CONFIG_HOME: path.join(w.dir, 'evilhome'),
        GIT_CONFIG_GLOBAL: path.join(w.dir, 'hostile.gitconfig'),
        GIT_CONFIG_SYSTEM: path.join(w.dir, 'hostile.gitconfig'),
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'http.proxy',
        GIT_CONFIG_VALUE_0: trapUrl,
        GIT_TRACE: path.join(evil, 'trace'),
        GIT_TRACE_CURL: path.join(evil, 'curl'),
        GIT_TRACE_REDACT: '0',
        GIT_ASKPASS: path.join(evil, 'askpass'),
        SSH_ASKPASS: path.join(evil, 'askpass'),
        http_proxy: trapUrl,
        HTTP_PROXY: trapUrl,
        https_proxy: trapUrl,
        ALL_PROXY: trapUrl,
        GIT_SSL_NO_VERIFY: '1',
        GIT_TEMPLATE_DIR: tpl,
      };
      const src = w.source('synth');
      for (const kind of ['push', 'pull'] as const) {
        const r = await job(w, { kind }, kind === 'push' ? w.bundle(src, 'refs/heads/main') : null, env);
        expect(r.result.ok, JSON.stringify(r.result)).toBe(true);
      }
      expect(fs.readdirSync(evil)).toEqual([]);
      expect(seen).toEqual([]);
      // what each git saw: the token never in arguments; in the environment only of the gits that talk to GitHub
      const calls = (await fsp.readFile(log, 'utf8')).split(/^(?=ARGS)/m).filter(Boolean);
      expect(calls.length).toBeGreaterThanOrEqual(7);
      // every fetch (push: from the bundle; pull: from GitHub) is followed at once by git fsck --strict of the fresh
      // repository: git ≤ 2.47 ignores transfer.fsckObjects for bundles (spec §13.8 step 6)
      const argLines = calls.map((call) => call.split('\n')[0]);
      const fetches = argLines.flatMap((a, i) => (/ \[fetch\] /.test(a) ? [i] : []));
      expect(fetches).toHaveLength(2);
      for (const i of fetches) expect(argLines[i + 1], argLines[i]).toMatch(/ \[fsck\] \[--no-progress\] \[--no-dangling\] \[--strict\]$/);
      const header = gitTokenEnv(w.url, TOKEN).GIT_CONFIG_VALUE_0;
      for (const call of calls) {
        const args = call.split('\n')[0];
        expect(args).not.toContain(TOKEN);
        expect(args).not.toContain(header.split(' ').pop()!);
        const envLines = call.split('\n').filter((l) => l.startsWith('ENV '));
        expect(envLines).toContain('ENV HOME=/nonexistent');
        expect(envLines).toContain('ENV GIT_CONFIG_GLOBAL=/dev/null');
        expect(envLines).toContain('ENV GIT_CONFIG_NOSYSTEM=1');
        expect(envLines.some((l) => /PROXY|proxy|GIT_TRACE|ASKPASS|GIT_SSL|TEMPLATE|XDG/.test(l))).toBe(false);
        const talks = / \[(ls-remote|push)\]| \[fetch\] \[--quiet\] \[--no-tags\] \[http/.test(args);
        expect(envLines.some((l) => l.includes(header)), args).toBe(talks);
      }
    } finally {
      trap.closeAllConnections();
      await new Promise<void>((r) => trap.close(() => r()));
    }
  });
});
