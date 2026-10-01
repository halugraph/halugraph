/**
 * Push / pull / import jobs on wsd's side (spec §13.8 steps 3–8):
 *
 *  1. validate the request (ids, kind, branch, the user token's shape);
 *  2. at most one job per user and `capacity.max_concurrent_jobs` overall (else `busy`);
 *  3. `verifyUserCanPush` with the session's user token (GitHub's own repository name is used from then on);
 *  4. mint an installation token for exactly that repository (`contents: write` for a push, `read` for a pull or an
 *     import: those only read);
 *  5. run the job through a transport — a job container over `docker attach` (`dockerJobTransport`), or a child
 *     process (`processJobTransport`, process backend) — writing the request line + (push) the bundle, reading the
 *     result line + (pull / import) the bundle; 10 minutes at most, then it is killed;
 *  6. revoke the token as soon as the result line is in, log the outcome (never the token), remove the job.
 *
 * The token is only ever in the job's stdin line: not in an argument, the environment, a label or a file.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { PassThrough } from 'node:stream';
import { isValidBranchName } from '../../shared/cloudNames';
import type { Clock, JobOutcome, JobRequest } from '../contracts';
import { cloudCommand } from '../entry';
import { jobOutcomeOf, readJobOutput, writeJobInput, type JobWireRequest } from '../job/protocol';
import { allocateSubnet, demuxDockerStream, discard, DockerError, JOBS_NETWORK, jobContainerName, jobContainerSpec, jobsNetworkSpec, LABEL_NETWORK, type DockerClient } from './docker';
import { GithubAppError, TOKEN_RE, isValidRepoFullName, type GithubApp } from './githubApp';
import { isValidSeq } from './volumes';

/** A job takes at most 10 minutes (spec §13.8 step 7). */
export const JOB_TIMEOUT_MS = 10 * 60_000;

export class JobRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JobRequestError';
  }
}

/**
 * Why a job request is malformed, or null. Import may leave the branch empty (the default branch); a push may name
 * the branch inside its bundle (`sourceBranch`, "Push as a new branch") when it differs from the pushed one.
 */
export function jobRequestProblem(r: JobRequest): string | null {
  if (!r || typeof r !== 'object') return 'not a request';
  if (!Number.isSafeInteger(r.user) || r.user <= 0) return 'user must be a GitHub id';
  if (!isValidSeq(r.seq)) return 'seq must be a workspace number';
  if (r.kind !== 'push' && r.kind !== 'pull' && r.kind !== 'import') return 'kind must be push, pull or import';
  if (!Number.isSafeInteger(r.installationId) || r.installationId <= 0) return 'installationId must be a positive integer';
  if (!Number.isSafeInteger(r.repoId) || r.repoId <= 0) return 'repoId must be a positive integer';
  if (typeof r.fullName !== 'string' || !isValidRepoFullName(r.fullName)) return 'fullName must be owner/repo';
  if (typeof r.branch !== 'string' || !(isValidBranchName(r.branch) || (r.kind === 'import' && r.branch === ''))) return 'branch is not a valid branch name';
  if (r.sourceBranch !== undefined) {
    if (r.kind !== 'push') return 'sourceBranch is for a push only';
    if (typeof r.sourceBranch !== 'string' || !isValidBranchName(r.sourceBranch)) return 'sourceBranch is not a valid branch name';
  }
  if (typeof r.userToken !== 'string' || !TOKEN_RE.test(r.userToken)) return 'userToken is missing or malformed';
  return null;
}

export interface RunningJob {
  stdin: Writable;
  stdout: Readable;
  /** Resolves with the exit code. */
  done: Promise<number>;
  /** Stop it now (timeout, abort). */
  kill(): Promise<void>;
  /** Remove what is left (container, temp folder); after `done`. */
  cleanup(): Promise<void>;
}

export interface JobTransport {
  start(p: { seq: number; user: number; k: string }): Promise<RunningJob>;
}

export interface DockerJobConfig {
  version: string;
  runtime: string;
  slice: string;
  dns: readonly string[];
  subnetPool: string;
  extraLabels?: Record<string, string>;
}

/** Jobs as containers (spec §13.8 step 5): create, attach (before start), wait, start; removed afterwards. */
export function dockerJobTransport(docker: DockerClient, c: DockerJobConfig, log: (line: string) => void = () => undefined): JobTransport {
  let networkReady: Promise<void> | null = null;
  const ensureNetwork = async (): Promise<void> => {
    if (await docker.inspectNetwork(JOBS_NETWORK)) return;
    const used = (await docker.listNetworks()).flatMap((n) => (n.IPAM?.Config ?? []).map((x) => x.Subnet ?? '')).filter(Boolean);
    const subnet = allocateSubnet(c.subnetPool, used, 0);
    if (!subnet) throw new Error('docker.subnet_pool has no free /28 for the jobs network');
    try {
      await docker.createNetwork(jobsNetworkSpec(subnet, { [LABEL_NETWORK]: '1', ...c.extraLabels }));
    } catch (e) {
      if (!(e instanceof DockerError && e.status === 409)) throw e;
    }
  };
  return {
    async start({ seq, user, k }) {
      networkReady ??= ensureNetwork().finally(() => {
        networkReady = null;
      });
      await networkReady;
      const name = jobContainerName(seq, k);
      const id = await docker.createContainer(name, jobContainerSpec({ seq, user, version: c.version, runtime: c.runtime, slice: c.slice, dns: c.dns, extraLabels: c.extraLabels }));
      const remove = async () => {
        await docker.removeContainer(id).catch((e) => log(`wsd: could not remove job ${name}: ${(e as Error).message}`));
      };
      try {
        const sock = await docker.attach(id);
        // handled from the start: a wait that fails while the job runs (dockerd restarting) must never become an
        // unhandled rejection, which would end wsd; the job then ends by its timeout or its output
        const done = docker.wait(id, 'next-exit').catch((e: unknown) => {
          log(`wsd: waiting for job ${name} failed: ${(e as Error).message}`);
          return -1;
        });
        await docker.startContainer(id);
        const { stdout, stderr } = demuxDockerStream(sock);
        discard(stderr);
        return {
          stdin: sock,
          stdout,
          done,
          async kill() {
            // the container first: closing the attach connection alone would look like the end of stdin
            await docker.killContainer(id).catch(() => undefined);
            sock.destroy();
            await remove();
          },
          cleanup: remove,
        };
      } catch (e) {
        await remove();
        throw e;
      }
    },
  };
}

/**
 * Jobs as child processes (process backend, spec §13.8): `halugraph-cloud job --work-dir <temp>` in its own
 * process group, with an environment of PATH (+ HALUGRAPH_FROM_SOURCE when running from the sources) only —
 * none of the gateway's variables. Linux / macOS only (cloud mode).
 */
export function processJobTransport(o: { workRoot: string; command?: (sub: string[]) => { command: string; args: string[]; env: Record<string, string> } }): JobTransport {
  const command = o.command ?? ((sub: string[]) => cloudCommand(sub));
  return {
    async start() {
      await fsp.mkdir(o.workRoot, { recursive: true, mode: 0o700 });
      const work = await fsp.mkdtemp(path.join(o.workRoot, 'job-'));
      const cmd = command(['job', '--work-dir', work]);
      const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin', ...cmd.env };
      if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
      const child: ChildProcess = spawn(cmd.command, cmd.args, { env, stdio: ['pipe', 'pipe', 'pipe'], detached: true, shell: false });
      child.stderr!.resume();
      const done = new Promise<number>((resolve) => {
        child.once('error', () => resolve(127));
        child.once('close', (code, signal) => resolve(signal ? 137 : (code ?? 1)));
      });
      const killTree = () => {
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      };
      child.stdin!.on('error', () => undefined);
      return {
        stdin: child.stdin!,
        stdout: child.stdout!,
        done,
        async kill() {
          killTree();
          await done;
          await fsp.rm(work, { recursive: true, force: true });
        },
        async cleanup() {
          killTree(); // the job's git children, should any outlive it
          await fsp.rm(work, { recursive: true, force: true });
        },
      };
    },
  };
}

export interface JobRunnerOptions {
  /** e.g. https://github.com (config github.git_url). */
  gitUrl: string;
  /** Process backend against the fake GitHub on http://127.0.0.1 only. */
  insecureHttp?: boolean;
  githubApp: GithubApp;
  transport: JobTransport;
  maxConcurrent: number;
  clock: Clock;
  log?: (line: string) => void;
  timeoutMs?: number;
}

export interface JobRunner {
  /** pull / import: `bundle` is exactly `bundleBytes` long. */
  run(r: JobRequest, input: Readable | null, signal?: AbortSignal): Promise<{ outcome: JobOutcome & { branch?: string }; bundle?: Readable; bundleBytes?: number }>;
  /** Jobs running now. */
  active(): number;
  /** wsd stops: kill every running job (its token is revoked as it ends); waits up to `timeoutMs` for them to end. */
  stopAll(timeoutMs?: number): Promise<void>;
}

export function createJobRunner(o: JobRunnerOptions): JobRunner {
  const log = o.log ?? (() => undefined);
  const busyUsers = new Set<number>();
  let running = 0;
  const timeoutMs = o.timeoutMs ?? JOB_TIMEOUT_MS;
  /** One per running job: aborted by the caller's signal or by `stopAll`. */
  const controllers = new Set<AbortController>();

  const audit = (r: JobRequest, fullName: string, outcome: JobOutcome & { branch?: string }, ms: number) =>
    log(
      JSON.stringify({
        event: `job-${r.kind}`,
        user: r.user,
        repo: fullName,
        branch: outcome.branch ?? r.branch,
        old: outcome.old ?? null,
        new: outcome.new ?? null,
        result: outcome.ok ? 'ok' : (outcome.code ?? 'failed'),
        ms: Math.round(ms),
      }),
    );

  return {
    active: () => running,

    async stopAll(waitMs = 10_000) {
      for (const c of controllers) c.abort();
      const until = performance.now() + waitMs;
      while (running > 0 && performance.now() < until) await new Promise((res) => setTimeout(res, 20));
    },

    async run(r, input, callerSignal) {
      const problem = jobRequestProblem(r);
      if (problem) throw new JobRequestError(problem);
      if (r.kind === 'push' && !input) throw new JobRequestError('a push needs the bundle');
      if (busyUsers.has(r.user)) return { outcome: { ok: false, code: 'busy', error: 'another push or pull of yours is still running' } };
      if (running >= o.maxConcurrent) return { outcome: { ok: false, code: 'busy', error: 'halugraph is busy with other pushes — try again in a minute' } };
      busyUsers.add(r.user);
      running++;
      const ac = new AbortController();
      controllers.add(ac);
      const signal = ac.signal;
      const onCaller = () => ac.abort();
      callerSignal?.addEventListener('abort', onCaller, { once: true });
      if (callerSignal?.aborted) ac.abort();
      const started = o.clock.now();
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        busyUsers.delete(r.user);
        running--;
        controllers.delete(ac);
        callerSignal?.removeEventListener('abort', onCaller);
      };
      let job: RunningJob | null = null;
      let token: string | null = null;
      const revoke = async () => {
        if (!token) return;
        const t = token;
        token = null;
        await o.githubApp.revoke(t).catch((e) => log(`wsd: could not revoke an installation token: ${(e as Error).message}`));
      };
      try {
        const perm = await o.githubApp.verifyUserCanPush(r.userToken, r.user, r.installationId, r.repoId);
        if (!perm.ok) {
          const outcome: JobOutcome = { ok: false, code: perm.code === 'failed' ? 'failed' : perm.code, error: perm.message };
          audit(r, r.fullName, outcome, o.clock.now() - started);
          release();
          return { outcome };
        }
        const fullName = perm.fullName;
        try {
          token = (await o.githubApp.installationToken(r.installationId, r.repoId, r.kind === 'push' ? 'write' : 'read')).token;
        } catch (e) {
          const missing = e instanceof GithubAppError && [403, 404, 422].includes(e.status);
          const outcome: JobOutcome = { ok: false, code: missing ? 'repo-missing' : 'failed', error: (e as Error).message };
          audit(r, fullName, outcome, o.clock.now() - started);
          release();
          return { outcome };
        }
        const wire: JobWireRequest = {
          token,
          gitUrl: o.gitUrl,
          repo: fullName,
          branch: r.branch,
          ...(r.sourceBranch !== undefined ? { sourceBranch: r.sourceBranch } : {}),
          kind: r.kind,
          ...(o.insecureHttp ? { insecureHttp: true } : {}),
        };
        job = await o.transport.start({ seq: r.seq, user: r.user, k: randomBytes(4).toString('hex') });
        const j = job;
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          void j.kill();
        }, timeoutMs);
        timer.unref?.();
        const onAbort = () => void j.kill();
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
        const finish = async () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          await revoke();
          await j.done.catch(() => undefined);
          await j.cleanup().catch(() => undefined);
          release();
        };
        const writing = writeJobInput(j.stdin, wire, input).catch((e) => {
          // the job died or the input failed: never let a half-sent bundle be pushed
          void j.kill();
          return e as Error;
        });
        const out = await readJobOutput(j.stdout);
        await revoke();
        const writeErr = await Promise.race([writing, new Promise<undefined>((res) => setTimeout(res, 0))]);
        const res = out.result;
        let outcome: JobOutcome & { branch?: string };
        if (timedOut) outcome = { ok: false, code: 'timeout', error: 'the job took longer than 10 minutes' };
        else if (signal?.aborted) outcome = { ok: false, code: 'failed', error: 'cancelled' };
        else if (writeErr instanceof Error && r.kind === 'push') outcome = { ok: false, code: 'failed', error: `the bundle could not be sent: ${writeErr.message}` };
        // pull / import: the branch the job fetched (import with '' → the default branch it found), never another
        else outcome = jobOutcomeOf(r, res);
        audit(r, fullName, outcome, o.clock.now() - started);
        if (outcome.ok && out.bundle) {
          // hand the bundle on; the job is finished once the caller has read it (or dropped it)
          const bundle = out.bundle;
          const pass = new PassThrough();
          bundle.pipe(pass);
          bundle.once('error', (e) => pass.destroy(e));
          let settled = false;
          const settle = () => {
            if (settled) return;
            settled = true;
            void finish();
          };
          pass.once('close', settle);
          pass.once('end', settle);
          bundle.once('error', settle);
          return { outcome, bundle: pass, bundleBytes: res.bundleBytes };
        }
        out.bundle?.destroy();
        await finish();
        return { outcome };
      } catch (e) {
        await revoke();
        if (job) {
          await job.kill().catch(() => undefined);
        }
        release();
        if (e instanceof JobRequestError) throw e;
        const outcome: JobOutcome = { ok: false, code: 'failed', error: `the job could not run: ${(e as Error).message}` };
        audit(r, r.fullName, outcome, o.clock.now() - started);
        return { outcome };
      }
    },
  };
}
