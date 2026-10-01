/**
 * `halugraph-cloud job` (spec §13.8 step 6): runs inside a job container (or, with the process backend, as a
 * child process with `--work-dir <temp folder>`). It reads `JobWireRequest` + (push) the bundle from stdin and
 * prints one `JobWireResult` line (+ the bundle for pull / import) on stdout.
 *
 *   push    git init --bare W/r.git; git fetch W/in.bundle refs/heads/<src>:refs/heads/<b> (<src> = sourceBranch,
 *           "Push as a new branch", else <b>); rm W/in.bundle; git fsck --no-dangling --strict;
 *           git ls-remote <url> refs/heads/<b> (the old sha); git push --porcelain <url> refs/heads/<b>:refs/heads/<b>
 *   pull    git init --bare W/r.git; git fetch <url> refs/heads/<b>:refs/heads/<b>; git fsck --no-dangling --strict;
 *           git bundle create W/out.bundle refs/heads/<b>; rm -r W/r.git; stream W/out.bundle
 *   import  the same; an empty branch means the repository's default branch (git ls-remote --symref <url> HEAD),
 *           reported as `branch` in the result
 *
 * After every fetch, `git fsck --no-dangling --strict` checks every object it brought (the fresh repository holds
 * nothing else): git ≤ 2.47 does not apply transfer.fsckObjects to bundles (measured on 2.43, Ubuntu 24.04's git);
 * for the fetch from GitHub it repeats what transfer.fsckObjects did. Every git runs with an environment built from
 * nothing (only PATH is taken over): GIT_CONFIG_NOSYSTEM=1, GIT_CONFIG_GLOBAL=/dev/null, HOME=/nonexistent,
 * GIT_TERMINAL_PROMPT=0, and `-c core.hooksPath=/dev/null
 * -c protocol.allow=never -c protocol.https.allow=always -c credential.helper= -c http.followRedirects=initial
 * -c transfer.fsckObjects=true`. The token reaches only the git children that talk to GitHub, as
 * GIT_CONFIG_COUNT=1 / GIT_CONFIG_KEY_0=http.<gitUrl>/.extraheader / GIT_CONFIG_VALUE_0=AUTHORIZATION: basic …
 * — never an argument, a file or a result. Never a force push.
 *
 * W is a tmpfs whose pages count against the job's memory limit (spec §13.8 step 5): a file leaves it as soon as
 * the next step no longer needs it, so a 2 GiB bundle and its pack are never there together with a second copy.
 */
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { GitErrorCode } from '../../shared/api';
import { isValidBranchName } from '../../shared/cloudNames';
import { encodeJobResult, MAX_BUNDLE_BYTES, MAX_JOB_LINE_BYTES, parseJobRequest, readLine, stripControls, type JobWireRequest, type JobWireResult } from './protocol';

export interface JobIo {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  /** Only PATH is read from it. */
  env: NodeJS.ProcessEnv;
}

/** A whole job takes at most 10 minutes (spec §13.8 step 7); git gets what is left of 9.5. */
export const JOB_BUDGET_MS = 9.5 * 60_000;

const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** The configuration every git of a job runs with (spec §13.8 step 6). */
export function gitSafetyConfig(insecureHttp: boolean): string[] {
  return [
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'protocol.allow=never',
    '-c',
    'protocol.https.allow=always',
    ...(insecureHttp ? ['-c', 'protocol.http.allow=always'] : []),
    '-c',
    'credential.helper=',
    '-c',
    'http.followRedirects=initial',
    '-c',
    'transfer.fsckObjects=true',
  ];
}

/** The environment of every git of a job: built from nothing but PATH. */
export function gitBaseEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return {
    PATH: env.PATH && env.PATH !== '' ? env.PATH : '/usr/local/bin:/usr/bin:/bin',
    HOME: '/nonexistent',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  };
}

/** The token, for the git children that talk to GitHub only. */
export function gitTokenEnv(gitUrl: string, token: string): Record<string, string> {
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${gitUrl}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
  };
}

class JobFailure extends Error {
  constructor(
    readonly code: GitErrorCode,
    message: string,
  ) {
    super(message);
  }
}

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

function parseArgs(argv: readonly string[]): { workDir: string } | { error: string } {
  let workDir = '/work';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--work-dir' && i + 1 < argv.length) workDir = argv[++i];
    else if (a.startsWith('--work-dir=')) workDir = a.slice('--work-dir='.length);
    else return { error: `unknown argument ${JSON.stringify(a)}` };
  }
  if (!path.isAbsolute(workDir)) return { error: '--work-dir must be an absolute path' };
  return { workDir };
}

export async function runJob(argv: string[], io: JobIo = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, env: process.env }): Promise<number> {
  const started = performance.now();
  const emit = async (r: JobWireResult) => {
    await new Promise<void>((resolve) => io.stdout.write(encodeJobResult(r), () => resolve()));
  };
  const args = parseArgs(argv);
  if ('error' in args) {
    await emit({ ok: false, code: 'failed', error: args.error });
    return 1;
  }
  let line: string | null;
  try {
    line = await readLine(io.stdin, MAX_JOB_LINE_BYTES);
  } catch {
    await emit({ ok: false, code: 'failed', error: 'the request line is too long' });
    return 1;
  }
  if (line === null) {
    await emit({ ok: false, code: 'failed', error: 'no request' });
    return 1;
  }
  const parsed = parseJobRequest(line);
  if (!parsed.ok) {
    await emit({ ok: false, code: 'failed', error: parsed.error });
    return 1;
  }
  const req = parsed.request;
  const work = args.workDir;
  const secrets = [req.token, gitTokenEnv(req.gitUrl, req.token).GIT_CONFIG_VALUE_0, Buffer.from(`x-access-token:${req.token}`).toString('base64')];
  const scrub = (text: string) => {
    let t = text;
    for (const s of secrets) t = t.split(s).join('***');
    return stripControls(t).trim().slice(-400);
  };
  const remaining = () => Math.max(1000, JOB_BUDGET_MS - (performance.now() - started));
  const remoteUrl = `${req.gitUrl}/${req.repo}.git`;
  const base = gitBaseEnv(io.env);

  const git = (gitArgs: string[], o: { token?: boolean; extraConfig?: string[] } = {}): Promise<GitResult> =>
    new Promise((resolve) => {
      const env = { ...base, ...(o.token ? gitTokenEnv(req.gitUrl, req.token) : {}) };
      const child = spawn('git', [...gitSafetyConfig(req.insecureHttp === true), ...(o.extraConfig ?? []), ...gitArgs], { env, cwd: work, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let errSize = 0;
      child.stdout.on('data', (c: Buffer) => out.push(c));
      child.stderr.on('data', (c: Buffer) => {
        errSize += c.length;
        if (errSize < 256 * 1024) err.push(c);
      });
      const timer = setTimeout(() => child.kill('SIGKILL'), remaining());
      child.on('error', () => undefined);
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        resolve({ code: signal ? 124 : (code ?? 1), stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
      });
    });

  const classify = (r: GitResult, what: string): JobFailure => {
    if (r.code === 124) return new JobFailure('timeout', `${what} took too long`);
    const e = r.stderr.toLowerCase();
    if (/couldn't find remote ref|no such ref/.test(e)) return new JobFailure('failed', `the branch ${req.branch} does not exist on GitHub`);
    if (/repository not found|\b404\b/.test(e)) return new JobFailure('repo-missing', 'the GitHub repository was not found (reconnect the repository)');
    if (/\b403\b|permission to .* denied|write access .* not granted/.test(e)) return new JobFailure('auth-failed', 'GitHub refused access to the repository');
    if (/authentication failed|\b401\b|could not read username|invalid username or token|terminal prompts disabled/.test(e)) return new JobFailure('auth-failed', 'GitHub did not accept the credentials');
    return new JobFailure('failed', `${what} failed: ${scrub(r.stderr) || `exit ${r.code}`}`);
  };
  const must = async (gitArgs: string[], what: string, o: { token?: boolean; extraConfig?: string[] } = {}) => {
    const r = await git(gitArgs, o);
    if (r.code !== 0) throw classify(r, what);
    return r;
  };
  const repoDir = path.join(work, 'r.git');
  const gd = `--git-dir=${repoDir}`;
  const created: string[] = [];
  /** Every object of the fresh repository (all the last fetch brought) passes git fsck --strict. */
  const fsckOrFail = async (what: string): Promise<void> => {
    const fsck = await git([gd, 'fsck', '--no-progress', '--no-dangling', '--strict']);
    if (fsck.code === 124) throw new JobFailure('timeout', 'git fsck took too long');
    if (fsck.code !== 0) throw new JobFailure('failed', `${what}: ${scrub(fsck.stderr) || `git fsck exit ${fsck.code}`}`);
  };

  try {
    await fsp.mkdir(work, { recursive: true });
    // a fresh tmpfs (docker) or a fresh temp folder (process backend): what the job works with must not predate it
    for (const name of ['r.git', 'in.bundle', 'out.bundle']) {
      if (await fsp.lstat(path.join(work, name)).catch(() => null)) throw new JobFailure('failed', `the work folder is not empty (${name})`);
    }
    if (req.kind === 'push') {
      const bundle = path.join(work, 'in.bundle');
      created.push(bundle);
      let size = 0;
      const limit = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          size += chunk.length;
          if (size > MAX_BUNDLE_BYTES) return cb(new JobFailure('failed', 'the bundle is larger than 2 GiB'));
          cb(null, chunk);
        },
      });
      await pipeline(io.stdin, limit, createWriteStream(bundle, { flags: 'wx', mode: 0o600 }));
      if (size === 0) throw new JobFailure('failed', 'no bundle was sent');
      created.push(repoDir);
      await must(['init', '--bare', '--quiet', repoDir], 'git init');
      // the bundle is a local file: allow the file transport for this one command only. "Push as a new branch":
      // the bundle holds the current branch (sourceBranch), stored and pushed under the new name
      const source = req.sourceBranch ?? req.branch;
      const fetched = await git([gd, 'fetch', '--quiet', '--no-tags', bundle, `refs/heads/${source}:refs/heads/${req.branch}`], { extraConfig: ['-c', 'protocol.file.allow=always'] });
      if (fetched.code !== 0) throw new JobFailure('failed', `the bundle is not valid: ${scrub(fetched.stderr) || `exit ${fetched.code}`}`);
      // /work is a tmpfs charged to the job's memory: the bundle goes as soon as its objects are in r.git
      await fsp.rm(bundle, { force: true });
      // git ≤ 2.47 does not apply transfer.fsckObjects to bundles (Ubuntu 24.04 ships 2.43): check every object
      // the bundle brought before anything is sent to GitHub
      await fsckOrFail('the bundle is not valid');
      const head = (await must([gd, 'rev-parse', '--verify', '--quiet', `refs/heads/${req.branch}^{commit}`], 'git rev-parse')).stdout.trim();
      if (!SHA_RE.test(head)) throw new JobFailure('failed', 'the bundle has no commit for the branch');
      const old = remoteSha((await must([gd, 'ls-remote', remoteUrl, `refs/heads/${req.branch}`], 'git ls-remote', { token: true })).stdout, `refs/heads/${req.branch}`);
      const pushed = await git([gd, 'push', '--porcelain', remoteUrl, `refs/heads/${req.branch}:refs/heads/${req.branch}`], { token: true });
      const outcome = parsePushPorcelain(pushed.stdout, req.branch);
      if (outcome === 'rejected') {
        await emit({ ok: false, rejected: true, code: 'rejected', old, new: head, error: `GitHub has commits on ${req.branch} that are not here (pull and merge, or push as a new branch)` });
        return 1;
      }
      if (pushed.code !== 0 || outcome === null) throw classify(pushed, 'git push');
      await emit({ ok: true, old, new: head });
      return 0;
    }

    // pull / import
    io.stdin.resume();
    let branch = req.branch;
    if (branch === '') {
      const sym = await must(['ls-remote', '--symref', remoteUrl, 'HEAD'], 'git ls-remote', { token: true });
      const m = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(sym.stdout);
      if (!m) throw new JobFailure('failed', 'the GitHub repository is empty');
      if (!isValidBranchName(m[1])) throw new JobFailure('failed', 'the default branch has a name halugraph cannot use');
      branch = m[1];
    }
    created.push(repoDir);
    await must(['init', '--bare', '--quiet', repoDir], 'git init');
    await must([gd, 'fetch', '--quiet', '--no-tags', remoteUrl, `refs/heads/${branch}:refs/heads/${branch}`], 'git fetch', { token: true });
    // the bundle the workspace gets is checked here too (spec §13.8): transfer.fsckObjects did it for the fetch
    await fsckOrFail('GitHub sent objects that are not valid');
    const head = (await must([gd, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], 'git rev-parse')).stdout.trim();
    if (!SHA_RE.test(head)) throw new JobFailure('failed', 'GitHub sent no commit for the branch');
    const out = path.join(work, 'out.bundle');
    created.push(out);
    await must([gd, 'bundle', 'create', '--quiet', out, `refs/heads/${branch}`], 'git bundle create');
    const st = await fsp.stat(out);
    if (st.size > MAX_BUNDLE_BYTES) throw new JobFailure('full', 'the repository is larger than 2 GiB');
    // the bundle holds everything now: the repository leaves the tmpfs (charged to the job's memory) before streaming
    await fsp.rm(repoDir, { recursive: true, force: true });
    await emit({ ok: true, new: head, branch, bundleBytes: st.size });
    await pipeline(createReadStream(out), io.stdout, { end: false });
    return 0;
  } catch (e) {
    const f = e instanceof JobFailure ? e : new JobFailure('failed', scrub(e instanceof Error ? e.message : String(e)));
    await emit({ ok: false, code: f.code, error: scrub(f.message) });
    return 1;
  } finally {
    for (const p of created) await fsp.rm(p, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The sha of exactly `ref` in `git ls-remote` output, or null. */
export function remoteSha(stdout: string, ref: string): string | null {
  for (const line of stdout.split('\n')) {
    const [sha, name] = line.split('\t');
    if (name === ref && SHA_RE.test(sha)) return sha;
  }
  return null;
}

/**
 * The outcome for `refs/heads/<b>` in `git push --porcelain` output: `ok` (pushed, new branch or up to date),
 * `rejected`, or null when the line is missing (an error before the push).
 */
export function parsePushPorcelain(stdout: string, branch: string): 'ok' | 'rejected' | null {
  const ref = `refs/heads/${branch}:refs/heads/${branch}`;
  for (const line of stdout.split('\n')) {
    const parts = line.split('\t');
    if (parts.length < 3 || parts[1] !== ref) continue;
    const flag = parts[0];
    if (flag === ' ' || flag === '*' || flag === '=') return 'ok';
    if (flag === '!') return 'rejected';
    return null; // '+' (forced) or '-' (deleted) never happen without a force refspec
  }
  return null;
}
