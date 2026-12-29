/**
 * The `process` backend's stand-in for wsd (M7, spec §13.1, §13.5, §13.8): the same `WsdApi` verbs, run in the
 * gateway's own process for development and tests. **No isolation** — `process` refuses to start unless
 * `insecure_dev: true` (src/cloud/config.ts).
 *
 *  - `ensureWorkspace` starts the supervisor as a child, `halugraph-cloud workspace --listen 127.0.0.1:0
 *    --key-file <f> …` (`cloudCommand`; with `auth: password` also `--public-host <host of public_url>`, a password
 *    user's `user.email` host, spec §13.4), with HOME = `data_dir/homes/<id>/` (a `plain-dir` volume) and a fresh
 *    0600 key file per start in `data_dir/run/<id>/`, and reads its `{"ready":{"port":N}}` line. Concurrent calls
 *    for one user share one start.
 *  - Children get an allow-listed environment (PATH, locale, TZ …; HOME, HALUGRAPH_HOME, the identity): never
 *    the gateway's own variables, so no `HALUGRAPH_DEV_*` secret reaches a workspace (spec §13 invariant 2), and
 *    neither does the `UV_THREADPOOL_SIZE` the launcher sets for `halugraph-cloud dev` / `gateway` (spec §13.3: never
 *    for what runs in a workspace — every Node program in its terminals would make that many pool threads).
 *    A workspace also gets `HALUGRAPH_AGENT_PATH`, the variables of e2e/fake-agents and *(OpenCode)* the OpenCode
 *    guards of the test servers (`WORKSPACE_ENV_PASSTHROUGH`), so e2e runs give it the fake agent CLIs, and a real
 *    `opencode` reached by mistake neither talks to OpenCode Zen nor updates itself; a job never does.
 *  - Children end when the gateway ends: the supervisor watches its stdin pipe (`--exit-with-stdin`) and
 *    stops its project servers; `stopWorkspace` is SIGTERM, ≤ 10 s, then the whole process tree.
 *  - `usage` walks the home (st_blocks, hard links once), at most every 10 minutes per user; the "total" is the
 *    user's quota and the inode total that of a real image (`quota / 8192`, `mkfs -i 8192`, spec §13.5).
 *  - `job` verifies the user's token and mints an installation token with the wsd area's GitHub App
 *    (`createGithubApp`; the key from `HALUGRAPH_DEV_GITHUB_APP_KEY`), then runs `halugraph-cloud job
 *    --work-dir <temp>` with the `JobWireRequest` line (+ `sourceBranch` for "Push as a new branch", + the bundle)
 *    on stdin (src/cloud/job/protocol.ts) and reads the result line (+ the bundle) from stdout; the outcome is
 *    `jobOutcomeOf` (an import of branch '' names the default branch the job found); the token is revoked and the
 *    folder removed afterwards. With `auth: password` (spec §13.3: no GitHub App) every job throws `WsdError`
 *    `not-configured`, as the real wsd does without a `github-app-key`: no App is built, the key variable is never
 *    read, nothing is started (Push runs inside the workspace there, spec §13.8).
 *  - `grow` is a no-op; `firewallCheck` is ok (there is no firewall).
 *  - *(halugraph AI, spec §13.17 Host layout)* each start makes `data_dir/run/<id>/ai/` (0700; anything else there —
 *    a link, a file — is removed, never followed), where the broker that `halugraph-cloud dev` and the harness run in this
 *    process binds the workspace's socket (`aiSocketPath`), and the supervisor gets `--ai-listen 127.0.0.1:0 --ai-socket
 *    <run>/ai/gemini.sock --ai-dir <run>/ai-files` (its forwarder on an ephemeral port, its OpenCode files next to the
 *    key). No Gemini or Google variable reaches it (the allow list).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { isValidBranchName, LOGIN_RE } from '../../shared/cloudNames';
import { pidAlive, signalAll } from '../../server/terminal/killTree';
import type { CloudConfig, Clock, EnsureWorkspaceRequest, JobOutcome, JobRequest, VolumeUsage, WorkspaceEndpoint, WsdApi, WsdStatusRow } from '../contracts';
import { cloudCommand } from '../entry';
import { isValidRepo, jobOutcomeOf, readJobOutput, writeJobInput, type JobWireRequest } from '../job/protocol';
import { killTree, readJsonLine, treeOf, waitForExit } from '../workspace/children';
import { supervisorPublicHost } from '../workspace/home';
import { MAX_RUNNING_PROJECTS_CAP, safeGitName, USAGE_MAX_AGE_MS } from '../workspace/protocol';
import type { CommandFor } from '../workspace/runner';
import { CachedMeasure, walkUsage } from '../workspace/usage';
import { createGithubApp, type GithubApp } from './githubApp';
import { WsdError } from './protocol';

/** The environment variable holding the GitHub App's PEM key for the process backend (spec §13.9). */
export const DEV_APP_KEY_ENV = 'HALUGRAPH_DEV_GITHUB_APP_KEY';

/** Variables a workspace or job child may inherit from the gateway (everything else is dropped). */
export const CHILD_ENV_ALLOWLIST: readonly string[] = ['PATH', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM', 'SHELL', 'SystemRoot', 'TMPDIR', 'TMP', 'TEMP'];

/**
 * Also passed to a workspace (never to a job): where its project servers look for agent CLIs
 * (`HALUGRAPH_AGENT_PATH`, src/server/terminal/agents.ts) and what the fake CLIs of e2e/fake-agents read — so an
 * e2e run gives workspaces the fakes instead of the machine's real `claude` / `codex` / `opencode` — and *(OpenCode,
 * spec §11.9)* the OpenCode guards every test server runs with (`OPENCODE_GUARD_ENV` of
 * src/cloud/testing/opencodeGuards.ts, which the harness sets in place of a developer's own values): a real
 * `opencode` reached by mistake then neither talks to OpenCode Zen nor updates itself. None is a secret; a model
 * sign-in (`*_API_KEY`, `OPENCODE_AUTH_CONTENT`) is never passed.
 */
export const WORKSPACE_ENV_PASSTHROUGH: readonly string[] = [
  'HALUGRAPH_AGENT_PATH',
  'HLG_FAKE_NODE',
  'HLG_FAKE_AGENT_LOG',
  'HLG_FAKE_TALKS',
  'HLG_FAKE_CLAUDE_VERSION',
  'HLG_FAKE_CODEX_VERSION',
  'HLG_FAKE_OPENCODE_VERSION',
  'OPENCODE_DISABLE_AUTOUPDATE',
  'OPENCODE_DISABLE_MODELS_FETCH',
  'OPENCODE_CONFIG_CONTENT',
];

export interface LocalWsdOptions {
  config: CloudConfig;
  clock: Clock;
  log: (line: string) => void;
  /** The GitHub App (tests: a fake); default `createGithubApp` with the key from `HALUGRAPH_DEV_GITHUB_APP_KEY`. */
  githubApp?: Pick<GithubApp, 'verifyUserCanPush' | 'installationToken' | 'revoke'>;
  /** How children are started (default `cloudCommand`). */
  command?: CommandFor;
  /** Where the allow-listed variables come from (default process.env). */
  env?: NodeJS.ProcessEnv;
  /** Supervisor ready line (default 90 s: a cold start from the sources is slow). */
  readyTimeoutMs?: number;
  /** SIGTERM → exit (default 10 s, spec §13.1). */
  stopTimeoutMs?: number;
  /** A whole job (default 10 min, spec §13.8). */
  jobTimeoutMs?: number;
}

export interface LocalWsd extends WsdApi {
  /** Resolves once `close()` (or a call of this) stopped every workspace and job. */
  shutdown(): Promise<void>;
}

interface Workspace {
  user: number;
  seq: number;
  ready: Promise<WorkspaceEndpoint>;
  endpoint: WorkspaceEndpoint | null;
  child: ChildProcess | null;
  keyFile: string;
  stopping: Promise<void> | null;
}

const POSIX = process.platform !== 'win32';

function positiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}

/** The allow-listed variables of `base` (plus those of `also`), then `extra`. */
export function childEnv(base: NodeJS.ProcessEnv, extra: Record<string, string>, also: readonly string[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of [...CHILD_ENV_ALLOWLIST, ...also]) if (base[k] !== undefined) env[k] = base[k];
  return { ...env, ...extra };
}

export function createLocalWsd(o: LocalWsdOptions): LocalWsd {
  const { config, clock, log } = o;
  const command: CommandFor = o.command ?? ((sub) => cloudCommand(sub));
  const baseEnv = o.env ?? process.env;
  const readyTimeoutMs = o.readyTimeoutMs ?? 90_000;
  const stopTimeoutMs = o.stopTimeoutMs ?? 10_000;
  const jobTimeoutMs = o.jobTimeoutMs ?? 10 * 60_000;
  const homesDir = path.join(config.dataDir, 'homes');
  const runDir = path.join(config.dataDir, 'run');
  const workspaces = new Map<number, Workspace>();
  const quotas = new Map<number, number>();
  const usageCache = new Map<number, CachedMeasure<VolumeUsage>>();
  const jobs = new Map<number, Promise<unknown>>();
  const jobChildren = new Set<ChildProcess>();
  /** Job clean-ups in progress (revoke, temp folder): `shutdown` waits for them. */
  const cleanups = new Set<Promise<void>>();
  let closing: Promise<void> | null = null;
  let app: LocalWsdOptions['githubApp'] | null = o.githubApp ?? null;

  const homeOf = (user: number): string => path.join(homesDir, String(user));

  const githubApp = (): NonNullable<LocalWsdOptions['githubApp']> => {
    if (app) return app;
    const pem = baseEnv[DEV_APP_KEY_ENV];
    if (!pem) throw new Error(`the process backend needs the GitHub App key in ${DEV_APP_KEY_ENV}`);
    app = createGithubApp({ appId: config.github.appId, privateKeyPem: pem, apiUrl: config.github.apiUrl, clock });
    return app;
  };

  const forward = (prefix: string, child: ChildProcess): void => {
    let partial = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (d: string) => {
      partial += d;
      const lines = partial.split('\n');
      partial = lines.pop()!.slice(-4096);
      for (const l of lines) if (l.trim()) log(`${prefix} ${l.slice(0, 2000)}`);
    });
  };

  const killChild = async (child: ChildProcess, known: readonly number[] = []): Promise<void> => {
    if (child.pid && child.exitCode === null && child.signalCode === null) await killTree(child.pid, known);
    signalAll(known.filter((p) => p !== child.pid && pidAlive(p)), 'SIGKILL');
    await waitForExit(child, 3000);
  };

  async function launch(ws: Workspace, r: EnsureWorkspaceRequest, signal?: AbortSignal): Promise<WorkspaceEndpoint> {
    const home = homeOf(r.user);
    const run = path.join(runDir, String(r.user));
    await fsp.mkdir(home, { recursive: true, mode: 0o700 });
    await fsp.mkdir(run, { recursive: true, mode: 0o700 });
    // (halugraph AI) the broker's socket folder: a real folder, private to the gateway's user (the broker runs here)
    const aiDir = path.join(run, 'ai');
    const old = await fsp.lstat(aiDir).catch(() => null);
    if (old && !old.isDirectory()) await fsp.unlink(aiDir);
    await fsp.mkdir(aiDir, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'EEXIST') throw err;
    });
    await fsp.chmod(aiDir, 0o700);
    // a fresh key for every start, in a 0600 file only the supervisor reads (never the environment)
    const key = crypto.randomBytes(32).toString('base64url');
    await fsp.rm(ws.keyFile, { force: true });
    await fsp.writeFile(ws.keyFile, `${key}\n`, { mode: 0o600, flag: 'wx' });
    const name = r.name ? safeGitName(r.name) : '';
    const publicHost = supervisorPublicHost(config);
    const cmd = command([
      'workspace',
      '--listen',
      '127.0.0.1:0',
      '--key-file',
      ws.keyFile,
      '--home',
      home,
      '--max-running-projects',
      String(r.limits.maxRunningProjects),
      '--user-id',
      String(r.user),
      '--login',
      r.login,
      ...(name ? ['--name', name] : []),
      // auth: password — a password user's user.email host (spec §13.4): the .gitconfig is there at the first start
      ...(publicHost ? ['--public-host', publicHost] : []),
      '--no-skel',
      '--exit-with-stdin',
      // (halugraph AI, spec §13.17) the forwarder on an ephemeral port, the socket the broker binds, the OpenCode files
      '--ai-listen',
      '127.0.0.1:0',
      '--ai-socket',
      path.join(aiDir, 'gemini.sock'),
      '--ai-dir',
      path.join(run, 'ai-files'),
    ]);
    const env = childEnv(baseEnv, { ...cmd.env, HOME: home, HALUGRAPH_HOME: path.join(home, '.halugraph'), USER: r.login, LOGNAME: r.login }, WORKSPACE_ENV_PASSTHROUGH);
    const child = spawn(cmd.command, cmd.args, { cwd: home, env, stdio: ['pipe', 'pipe', 'pipe'], detached: POSIX, windowsHide: true });
    ws.child = child;
    child.stdin!.on('error', () => undefined); // never written: its end tells the supervisor the gateway is gone
    forward(`[workspace ${r.user}]`, child);
    child.once('exit', (code, sig) => {
      if (workspaces.get(r.user) === ws) {
        workspaces.delete(r.user);
        if (!ws.stopping) log(`wsd(process): the workspace of ${r.user} exited (${sig ?? code})`);
      }
    });
    let port: unknown;
    try {
      const { value } = await readJsonLine(child.stdout!, { timeoutMs: readyTimeoutMs, signal });
      port = (value.ready as { port?: unknown } | undefined)?.port;
      if (!positiveInt(port) || port > 65535) throw new Error('the supervisor sent no valid ready line');
    } catch (err) {
      await killChild(child);
      throw new Error(`the workspace of ${r.user} did not start: ${(err as Error).message}`);
    }
    child.stdout!.resume();
    ws.endpoint = { host: '127.0.0.1', port, key, startedAt: new Date(clock.now()).toISOString(), version: r.version };
    return ws.endpoint;
  }

  async function stopOne(user: number, reason: string): Promise<void> {
    const ws = workspaces.get(user);
    if (!ws) return;
    ws.stopping ??= (async () => {
      await ws.ready.catch(() => undefined);
      const child = ws.child;
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        log(`wsd(process): stopping the workspace of ${user} (${reason})`);
        const members = POSIX ? await treeOf(child.pid) : [];
        child.kill('SIGTERM');
        if (!(await waitForExit(child, stopTimeoutMs))) log(`wsd(process): the workspace of ${user} did not stop within ${stopTimeoutMs} ms; killing it`);
        await killChild(child, members);
      }
      if (workspaces.get(user) === ws) workspaces.delete(user);
      await fsp.rm(ws.keyFile, { force: true }).catch(() => undefined);
    })();
    return ws.stopping;
  }

  async function stopAll(reason: string): Promise<void> {
    await Promise.all([...workspaces.keys()].map((u) => stopOne(u, reason)));
  }

  function measureUsage(user: number): CachedMeasure<VolumeUsage> {
    let m = usageCache.get(user);
    if (!m) {
      m = new CachedMeasure<VolumeUsage>(clock, USAGE_MAX_AGE_MS, async () => {
        const walked = await walkUsage(homeOf(user));
        const total = quotas.get(user) ?? config.limits.quotaGb * 1024 ** 3;
        return { bytesUsed: walked.bytes, bytesTotal: total, inodesUsed: walked.inodes, inodesTotal: Math.floor(total / 8192) };
      });
      usageCache.set(user, m);
    }
    return m;
  }

  const fail = (code: JobOutcome['code'], error: string): { outcome: JobOutcome } => ({ outcome: { ok: false, code, error } });

  async function runJob(r: JobRequest, input: Readable | null, signal?: AbortSignal): Promise<{ outcome: JobOutcome; bundle?: Readable }> {
    if (config.auth === 'password') {
      input?.destroy();
      throw new WsdError('not-configured', 'there is no GitHub App with auth: password (Push runs in the workspace)');
    }
    if (!positiveInt(r.user) || !positiveInt(r.installationId) || !positiveInt(r.repoId)) return fail('failed', 'invalid job request');
    if (r.kind !== 'push' && r.kind !== 'pull' && r.kind !== 'import') return fail('failed', 'invalid job kind');
    if (!(isValidBranchName(r.branch) || (r.kind === 'import' && r.branch === ''))) return fail('failed', 'invalid branch name');
    if (r.sourceBranch !== undefined && (r.kind !== 'push' || typeof r.sourceBranch !== 'string' || !isValidBranchName(r.sourceBranch))) return fail('failed', 'invalid source branch');
    if (r.kind === 'push' && !input) return fail('failed', 'a push needs a bundle');
    if (closing) return fail('failed', 'wsd is shutting down');
    if (jobs.has(r.user) || jobs.size >= config.capacity.maxConcurrentJobs) {
      input?.destroy();
      return fail('busy', 'another push, pull or import is running — try again in a moment');
    }
    let release!: () => void;
    jobs.set(
      r.user,
      new Promise<void>((res) => (release = res)),
    );
    const done = (): void => {
      if (jobs.get(r.user)) jobs.delete(r.user);
      release();
    };
    let tmp: string | null = null;
    let token: string | null = null;
    let child: ChildProcess | null = null;
    let cleaning: Promise<void> | null = null;
    const cleanup = (): Promise<void> => {
      cleaning ??= (async () => {
        if (child) jobChildren.delete(child);
        if (jobs.get(r.user)) jobs.delete(r.user); // the slot frees as soon as the job ended; revoking follows
        if (token) await Promise.resolve(githubApp().revoke(token)).catch((err: Error) => log(`wsd(process): revoking a job token failed: ${err.message}`));
        if (tmp) await fsp.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
        done();
      })();
      cleanups.add(cleaning);
      void cleaning.finally(() => cleanups.delete(cleaning!));
      return cleaning;
    };
    try {
      const gh = githubApp();
      const perm = await gh.verifyUserCanPush(r.userToken, r.user, r.installationId, r.repoId);
      if (!perm.ok) {
        input?.destroy();
        await cleanup();
        return fail(perm.code, perm.message);
      }
      if (!isValidRepo(perm.fullName)) {
        input?.destroy();
        await cleanup();
        return fail('failed', 'GitHub sent an invalid repository name');
      }
      ({ token } = await gh.installationToken(r.installationId, r.repoId, r.kind === 'push' ? 'write' : 'read'));
      tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-job-'));
      const cmd = command(['job', '--work-dir', tmp]);
      const c = spawn(cmd.command, cmd.args, { cwd: tmp, env: childEnv(baseEnv, { ...cmd.env, HOME: tmp }), stdio: ['pipe', 'pipe', 'pipe'], detached: POSIX, windowsHide: true });
      child = c;
      jobChildren.add(c);
      forward(`[job ${r.user}]`, c);
      const exited = new Promise<void>((res) => c.once('close', () => res()));
      const kill = (): void => void killChild(c);
      const timer = setTimeout(() => {
        log(`wsd(process): a ${r.kind} job of ${r.user} ran longer than ${jobTimeoutMs} ms; killed`);
        kill();
      }, jobTimeoutMs);
      timer.unref();
      signal?.addEventListener('abort', kill, { once: true });
      const wire: JobWireRequest = {
        token,
        gitUrl: config.github.gitUrl.replace(/\/+$/, ''),
        repo: perm.fullName,
        branch: r.branch,
        ...(r.sourceBranch !== undefined ? { sourceBranch: r.sourceBranch } : {}),
        kind: r.kind,
      };
      if (wire.gitUrl.startsWith('http:')) wire.insecureHttp = true;
      c.stdin!.on('error', () => undefined);
      void writeJobInput(c.stdin!, wire, r.kind === 'push' ? input : null).catch(() => {
        c.stdin!.destroy();
        input?.destroy();
      });
      const { result, bundle: sent } = await readJobOutput(c.stdout!);
      // pull / import: the branch the job fetched (import of '' → the default branch it found), never another
      const outcome = jobOutcomeOf(r, result);
      const bundle = outcome.ok ? sent : undefined;
      if (sent && !bundle) sent.destroy(); // a refused outcome never hands its bundle on
      // the token is revoked and the folder removed once the job ended and its bundle was read (or dropped)
      const bundleDone = bundle ? new Promise<void>((res) => bundle.once('close', () => res())) : Promise.resolve();
      if (!bundle) c.stdout!.resume();
      void Promise.all([exited, bundleDone]).finally(() => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', kill);
        void cleanup();
      });
      if (!bundle) await exited;
      return bundle ? { outcome, bundle } : { outcome };
    } catch (err) {
      input?.destroy();
      if (child) await killChild(child);
      await cleanup();
      return fail('failed', (err as Error).message.slice(0, 300));
    }
  }

  const api: LocalWsd = {
    async ping() {
      return { version: config.version };
    },
    async ensureWorkspace(r, signal) {
      if (closing) throw new Error('wsd is shutting down');
      if (!positiveInt(r.user) || !Number.isSafeInteger(r.seq) || r.seq < 0 || typeof r.login !== 'string' || !LOGIN_RE.test(r.login)) throw new Error('invalid workspace request');
      const running = r.limits?.maxRunningProjects;
      if (!positiveInt(running) || running > MAX_RUNNING_PROJECTS_CAP || !positiveInt(r.limits.quotaBytes)) throw new Error('invalid workspace request (limits)');
      quotas.set(r.user, r.limits.quotaBytes);
      for (;;) {
        const existing = workspaces.get(r.user);
        if (!existing) break;
        if (!existing.stopping) return existing.ready;
        await existing.stopping; // a stop in progress ends first, then a new start
      }
      const ws: Workspace = { user: r.user, seq: r.seq, ready: Promise.resolve(null as unknown as WorkspaceEndpoint), endpoint: null, child: null, keyFile: path.join(runDir, String(r.user), 'workspace.key'), stopping: null };
      workspaces.set(r.user, ws);
      ws.ready = launch(ws, r, signal).catch(async (err: unknown) => {
        if (workspaces.get(r.user) === ws) workspaces.delete(r.user);
        await fsp.rm(ws.keyFile, { force: true }).catch(() => undefined);
        throw err;
      });
      return ws.ready;
    },
    stopWorkspace: stopOne,
    stopAll,
    async status(): Promise<WsdStatusRow[]> {
      return [...workspaces.values()].flatMap((w) => (w.endpoint && !w.stopping ? [{ user: w.user, seq: w.seq, endpoint: { ...w.endpoint } }] : []));
    },
    async usage(user) {
      if (!positiveInt(user)) return null;
      const st = await fsp.stat(homeOf(user)).catch(() => null);
      if (!st?.isDirectory()) return null;
      return measureUsage(user).get();
    },
    async grow() {
      // plain-dir volumes have no size to grow (spec §13.5)
    },
    job: runJob,
    async firewallCheck() {
      return { ok: true, missing: [] };
    },
    close() {
      void api.shutdown();
    },
    shutdown() {
      closing ??= (async () => {
        await Promise.all([stopAll('shutdown'), ...[...jobChildren].map((c) => killChild(c))]);
        await Promise.all([...jobs.values(), ...cleanups]);
        // a clean-up that started while we waited (a job that just ended)
        while (cleanups.size) await Promise.all([...cleanups]);
      })();
      return closing;
    },
  };
  return api;
}
