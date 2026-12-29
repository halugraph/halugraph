/**
 * The process backend's wsd (spec §13.1, §13.5, §13.8): real supervisors as children (through a launcher that
 * runs `runSupervisor` from the sources), a fake GitHub App and a fake job. Linux / macOS only: cloud mode is
 * Linux-only (spec §13); `cloudPlatformProblem` is tested on every OS.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pidAlive } from '../../server/terminal/killTree';
import { removeTree, spawnNodeWatched } from '../../server/testSpawn';
import type { CloudConfig, EnsureWorkspaceRequest, JobRequest } from '../contracts';
import { readJsonLine } from '../workspace/children';
import { WORKSPACE_KEY_HEADER } from '../workspace/protocol';
import type { CommandFor } from '../workspace/runner';
import { INERT_GITHUB } from '../config';
import { childEnv, createLocalWsd, DEV_APP_KEY_ENV, WORKSPACE_ENV_PASSTHROUGH, type LocalWsd } from './local';
import { WsdError } from './protocol';
import { aiKeyOf } from '../aiKey';

const POSIX = process.platform !== 'win32';
const LINUX = process.platform === 'linux';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const TSX_API = pathToFileURL(path.join(REPO, 'node_modules', 'tsx', 'dist', 'esm', 'api', 'index.mjs')).href;
const SUPERVISOR_TS = pathToFileURL(path.join(REPO, 'src', 'cloud', 'workspace', 'supervisor.ts')).href;
const LOCAL_TS = pathToFileURL(path.join(REPO, 'src', 'cloud', 'wsd', 'local.ts')).href;

let dir: string;
let now: number;
let wsd: LocalWsd | null = null;

function config(over: Partial<CloudConfig> = {}): CloudConfig {
  const limits = { quotaGb: 1, cpus: 1, memoryGb: 1, pids: 64, tmpGb: 1, maxProjects: 5, maxRunningProjects: 2, maxAttachmentMb: 10 };
  return {
    publicUrl: 'http://hlg.localhost:1',
    previewDomain: 'hlgpv.localhost',
    previewSameSite: false,
    previewPort: 1,
    listen: { kind: 'tcp', host: '127.0.0.1', port: 0 },
    dataDir: path.join(dir, 'data dir ä'),
    aclPath: path.join(dir, 'acl.yaml'),
    insecureDev: true,
    auth: 'github',
    github: { appId: 1, appSlug: 'halugraph', clientId: 'Iv1', apiUrl: 'http://127.0.0.1:9', webUrl: 'http://127.0.0.1:9', gitUrl: 'http://127.0.0.1:9' },
    backend: 'process',
    docker: { runtime: 'runc', subnetPool: '10.213.0.0/16', dns: [], slice: 'x.slice', uidBase: 2000000, codexSandbox: 'none', wsdSocket: '/nonexistent' },
    store: { images: '/nonexistent', mounts: '/nonexistent', preallocate: true, budgetGb: 10, overcommit: 1, hostMinFreeGb: 0 },
    firewall: { extraBlocked: [] },
    limits,
    limitsMax: { quotaGb: 2, cpus: 2, memoryGb: 2, pids: 128, maxProjects: 10, maxRunningProjects: 4 },
    capacity: { maxRunningWorkspaces: 4, maxCommittedMemoryGb: 8, minMemAvailableGb: 0, maxConcurrentJobs: 2 },
    idle: { stopAfterMin: 30, unattendedMaxH: 8 },
    sessions: { idleHours: 72, absoluteDays: 14, perUser: 20 },
    version: '0.1.0-test',
    ...over,
  };
}

function ensureReq(user = 7, login = 'artist'): EnsureWorkspaceRequest {
  return {
    user,
    seq: user,
    login,
    name: 'An Artist',
    limits: { quotaBytes: 1024 ** 3, cpus: 1, memoryBytes: 1024 ** 3, pids: 64, maxProjects: 5, maxRunningProjects: 2, maxAttachmentBytes: 10 * 1024 * 1024, tmpBytes: 1024 ** 3 },
    version: '0.1.0-test',
  };
}

/** Launchers written at runtime: the supervisor from the sources, a scriptable fake job. */
async function commands(): Promise<CommandFor> {
  const launcher = path.join(dir, 'launch-supervisor.mjs');
  await fsp.writeFile(launcher, `import { register } from ${JSON.stringify(TSX_API)};\nregister();\nconst m = await import(${JSON.stringify(SUPERVISOR_TS)});\nprocess.exitCode = await m.runSupervisor(process.argv.slice(3));\n`);
  const job = path.join(dir, 'fake-job.mjs');
  await fsp.writeFile(
    job,
    `import fs from 'node:fs';
const workDir = process.argv[process.argv.indexOf('--work-dir') + 1];
const record = (o) => fs.appendFileSync(${JSON.stringify(path.join(dir, 'job-record.jsonl'))}, JSON.stringify(o) + '\\n');
let buf = Buffer.alloc(0);
let req = null;
process.stdin.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  if (!req) { const nl = buf.indexOf(10); if (nl < 0) return; req = JSON.parse(buf.subarray(0, nl).toString()); buf = buf.subarray(nl + 1); }
});
process.stdin.on('end', () => {
  record({ req, input: buf.toString('base64'), argv: process.argv.slice(2), env: process.env, workDir, workDirExists: fs.existsSync(workDir) });
  if (req.repo.endsWith('/hang')) { setInterval(() => {}, 1000); return; }
  if (req.kind === 'push') { process.stdout.write(JSON.stringify({ ok: true, old: null, new: 'c'.repeat(40) }) + '\\n'); return; }
  const bundle = Buffer.from('# v2 git bundle\\npulled bytes for ' + req.branch);
  // an import of '' fetches the default branch ('trunk' here) and names it; owner/nobranch names none
  const branch = req.repo.endsWith('/nobranch') ? {} : { branch: req.branch || 'trunk' };
  process.stdout.write(JSON.stringify({ ok: true, new: 'd'.repeat(40), ...branch, bundleBytes: bundle.length }) + '\\n');
  process.stdout.write(bundle);
});
`,
  );
  return (sub) => {
    if (sub[0] === 'workspace') return { command: process.execPath, args: [launcher, ...sub], env: {} };
    if (sub[0] === 'job') return { command: process.execPath, args: [job, ...sub], env: {} };
    throw new Error(`unexpected subcommand ${sub[0]}`);
  };
}

function fakeApp() {
  const calls: string[] = [];
  return {
    calls,
    revoked: [] as string[],
    /** A slow GitHub: revoking takes this long. */
    revokeDelayMs: 0,
    async verifyUserCanPush(userToken: string, userId: number, installationId: number, repoId: number) {
      calls.push(`verify ${userId} ${installationId} ${repoId}`);
      if (userToken !== 'user-token-ok') return { ok: false as const, code: 'auth-required' as const, message: 'the GitHub authorization expired' };
      return { ok: true as const, fullName: repoId === 66 ? 'owner/hang' : repoId === 67 ? 'owner/nobranch' : 'owner/repo', private: true };
    },
    async installationToken(installationId: number, repoId: number, access: 'read' | 'write' = 'write') {
      calls.push(`token ${installationId} ${repoId} ${access}`);
      return { token: 'ghs_installationTOKEN123', expiresAt: '2026-10-01T13:00:00Z' };
    },
    async revoke(token: string) {
      if (this.revokeDelayMs) await new Promise((r) => setTimeout(r, this.revokeDelayMs));
      this.revoked.push(token);
    },
  };
}

function get(port: number, urlPath: string, key: string | null): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (key) headers[WORKSPACE_KEY_HEADER] = key;
    http
      .get({ host: '127.0.0.1', port, path: urlPath, headers, agent: false }, (res) => {
        const c: Buffer[] = [];
        res.on('data', (d: Buffer) => c.push(d));
        res.on('end', () => {
          let json: unknown = null;
          try {
            json = JSON.parse(Buffer.concat(c).toString());
          } catch {
            // not JSON
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      })
      .on('error', reject);
  });
}

function post(port: number, urlPath: string, key: string, body: unknown): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'POST', headers: { [WORKSPACE_KEY_HEADER]: key, 'content-type': 'application/json', 'content-length': String(data.length) }, agent: false }, (res) => {
      const c: Buffer[] = [];
      res.on('data', (d: Buffer) => c.push(d));
      res.on('end', () => {
        let json: unknown = null;
        try {
          json = JSON.parse(Buffer.concat(c).toString());
        } catch {
          // not JSON
        }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

/** Pids of processes whose command line mentions `needle` or whose working folder is inside it (Linux /proc). */
function pidsMentioning(needle: string): number[] {
  if (!LINUX) return [];
  const out: number[] = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      const cmd = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8');
      let cwd = '';
      try {
        cwd = fs.readlinkSync(`/proc/${name}/cwd`);
      } catch {
        // not ours
      }
      if (cmd.includes(needle) || cwd.startsWith(needle)) out.push(Number(name));
    } catch {
      // gone
    }
  }
  return out;
}

async function waitFor(check: () => boolean, ms = 10_000): Promise<boolean> {
  for (let t = 0; t < ms; t += 50) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return check();
}

function jobRecords(): { req: Record<string, unknown>; input: string; argv: string[]; env: Record<string, string>; workDir: string; workDirExists: boolean }[] {
  const f = path.join(dir, 'job-record.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
}

async function collect(s: Readable): Promise<Buffer> {
  const c: Buffer[] = [];
  for await (const d of s) c.push(d as Buffer);
  return Buffer.concat(c);
}

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg local wsd-'));
  now = Date.UTC(2026, 9, 1, 12, 0, 0);
});
afterEach(async () => {
  await wsd?.shutdown();
  wsd = null;
  for (const pid of pidsMentioning(dir)) process.kill(pid, 'SIGKILL');
  await removeTree(dir);
});

async function make(over: Partial<Parameters<typeof createLocalWsd>[0]> = {}): Promise<LocalWsd & { app: ReturnType<typeof fakeApp> }> {
  const app = fakeApp();
  wsd = createLocalWsd({
    config: config(),
    clock: { now: () => now },
    log: () => undefined,
    githubApp: app,
    command: await commands(),
    env: { ...process.env, HALUGRAPH_DEV_SESSION_KEY: 'secret-session-key', HALUGRAPH_DEV_GITHUB_APP_KEY: 'secret-pem', GITHUB_TOKEN: 'secret-gh' },
    stopTimeoutMs: 5000,
    ...over,
  });
  return Object.assign(wsd, { app });
}

describe('childEnv', () => {
  it('keeps only allow-listed variables plus the given ones', () => {
    expect(childEnv({ PATH: '/bin', LANG: 'C.UTF-8', HALUGRAPH_DEV_SESSION_KEY: 's', GITHUB_TOKEN: 't', AWS_SECRET_ACCESS_KEY: 'a', HALUGRAPH_AGENT_PATH: '/f' }, { HOME: '/h' })).toEqual({ PATH: '/bin', LANG: 'C.UTF-8', HOME: '/h' });
  });
  it('workspaces also get the agent-finding variables of e2e/fake-agents and the OpenCode guards (spec §11.9), and only those', () => {
    expect([...WORKSPACE_ENV_PASSTHROUGH].sort()).toEqual([
      'HALUGRAPH_AGENT_PATH',
      'HLG_FAKE_AGENT_LOG',
      'HLG_FAKE_CLAUDE_VERSION',
      'HLG_FAKE_CODEX_VERSION',
      'HLG_FAKE_NODE',
      'HLG_FAKE_OPENCODE_VERSION',
      'HLG_FAKE_TALKS',
      'OPENCODE_CONFIG_CONTENT',
      'OPENCODE_DISABLE_AUTOUPDATE',
      'OPENCODE_DISABLE_MODELS_FETCH',
    ]);
    // (OpenCode) a model sign-in of the gateway's environment never reaches a workspace
    const signIns = { ANTHROPIC_API_KEY: 'sk-a', OPENAI_API_KEY: 'sk-o', OPENCODE_AUTH_CONTENT: '{"x":{}}', OPENCODE_CONFIG: '/c.json' };
    expect(childEnv({ PATH: '/bin', ...signIns, OPENCODE_DISABLE_AUTOUPDATE: '1' }, { HOME: '/h' }, WORKSPACE_ENV_PASSTHROUGH)).toEqual({ PATH: '/bin', OPENCODE_DISABLE_AUTOUPDATE: '1', HOME: '/h' });
    const base = { PATH: '/bin', HALUGRAPH_AGENT_PATH: '/fake agents', HLG_FAKE_NODE: '/n', HLG_FAKE_AGENT_LOG: '/l', HLG_FAKE_CLAUDE_VERSION: '9', HALUGRAPH_DEV_SESSION_KEY: 's', HALUGRAPH_HOME: '/gw' };
    expect(childEnv(base, { HOME: '/h' }, WORKSPACE_ENV_PASSTHROUGH)).toEqual({ PATH: '/bin', HALUGRAPH_AGENT_PATH: '/fake agents', HLG_FAKE_NODE: '/n', HLG_FAKE_AGENT_LOG: '/l', HLG_FAKE_CLAUDE_VERSION: '9', HOME: '/h' });
  });
});

describe.skipIf(!POSIX)('createLocalWsd (cloud mode is Linux-only, spec §13)', () => {
  it('ensureWorkspace starts a supervisor with a fresh 0600 key; concurrent calls share it; it answers only with the key', async () => {
    const w = await make();
    const [a, b] = await Promise.all([w.ensureWorkspace(ensureReq()), w.ensureWorkspace(ensureReq())]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ host: '127.0.0.1', version: '0.1.0-test', startedAt: '2026-10-01T12:00:00.000Z' });
    expect(a.key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const keyFile = path.join(dir, 'data dir ä', 'run', '7', 'workspace.key');
    expect(fs.readFileSync(keyFile, 'utf8').trim()).toBe(a.key);
    expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
    expect((await get(a.port, '/control/projects', a.key)).json).toEqual({ projects: [] });
    expect((await get(a.port, '/control/projects', null)).status).toBe(403);
    expect((await get(a.port, '/control/projects', 'x'.repeat(43))).status).toBe(403);
    expect(await w.status()).toEqual([{ user: 7, seq: 7, endpoint: a }]);
    // the home is a plain-dir volume, seeded on the first start
    const home = path.join(dir, 'data dir ä', 'homes', '7');
    expect(fs.readFileSync(path.join(home, '.gitconfig'), 'utf8')).toContain('7+artist@users.noreply.github.com');
    expect(fs.existsSync(path.join(home, 'projects'))).toBe(true);
    expect(fs.existsSync(path.join(home, '.bashrc'))).toBe(false); // --no-skel: nothing of the host's /etc/skel
  });

  it.skipIf(!LINUX)('Linux: no secret of the gateway reaches the supervisor’s environment or argv; the key is never in its environment', async () => {
    const w = await make();
    const e = await w.ensureWorkspace(ensureReq());
    const [pid] = pidsMentioning(path.join(dir, 'data dir ä', 'run', '7', 'workspace.key'));
    expect(pid).toBeGreaterThan(0);
    const environ = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
    const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    for (const secret of ['secret-session-key', 'secret-pem', 'secret-gh', e.key]) {
      expect(environ).not.toContain(secret);
      expect(cmdline).not.toContain(secret);
    }
    expect(environ).toContain(`HOME=${path.join(dir, 'data dir ä', 'homes', '7')}`);
  });

  it.skipIf(!LINUX)('Linux: a workspace gets HALUGRAPH_AGENT_PATH, the fake agents’ variables (e2e) and the OpenCode guards, a job does not', async () => {
    const fake = {
      HALUGRAPH_AGENT_PATH: path.join(dir, 'fake agents'),
      HLG_FAKE_NODE: process.execPath,
      HLG_FAKE_AGENT_LOG: path.join(dir, 'fake agents', 'launches.jsonl'),
      HLG_FAKE_CODEX_VERSION: 'codex-cli 9.9.9',
      HLG_FAKE_OPENCODE_VERSION: '1.99.0',
      // (OpenCode, spec §11.9) a real `opencode` reached by mistake neither talks to OpenCode Zen nor updates itself
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_CONFIG_CONTENT: '{"disabled_providers":["opencode"]}',
    };
    const w = await make({ env: { ...process.env, ...fake, HALUGRAPH_DEV_SESSION_KEY: 'secret-session-key', HALUGRAPH_SOMETHING: 'not passed', HLG_TEST_SIGN_IN_API_KEY: 'sk-not-passed', OPENCODE_AUTH_CONTENT: 'auth-not-passed' } });
    await w.ensureWorkspace(ensureReq());
    const [pid] = pidsMentioning(path.join(dir, 'data dir ä', 'run', '7', 'workspace.key'));
    const environ = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
    for (const [k, v] of Object.entries(fake)) expect(environ).toContain(`${k}=${v}`);
    expect(environ.join('\n')).not.toMatch(/HALUGRAPH_SOMETHING|secret-session-key|sk-not-passed|auth-not-passed/);
    const r = await w.job({ user: 7, seq: 7, kind: 'push', installationId: 5, repoId: 6, fullName: 'owner/repo', branch: 'main', userToken: 'user-token-ok' }, Readable.from([Buffer.from('B')]));
    expect(r.outcome.ok).toBe(true);
    const [rec] = jobRecords();
    for (const k of Object.keys(fake)) expect(rec.env[k], k).toBeUndefined();
  });

  it('(halugraph AI, spec §13.17) each start makes run/<id>/ai/ (0700) for the in-process broker, and the supervisor writes its key next to it in ai-files/', async () => {
    const w = await make();
    const run = path.join(dir, 'data dir ä', 'run', '7');
    // a link left in its place is replaced by a real folder, never followed
    const outside = path.join(dir, 'outside');
    await fsp.mkdir(outside, { mode: 0o755 });
    await fsp.chmod(outside, 0o755);
    await fsp.mkdir(run, { recursive: true });
    await fsp.symlink(outside, path.join(run, 'ai'));
    const ep = await w.ensureWorkspace(ensureReq());
    expect(fs.lstatSync(path.join(run, 'ai')).isDirectory()).toBe(true);
    expect(fs.lstatSync(path.join(run, 'ai')).mode & 0o777).toBe(0o700);
    expect(fs.statSync(outside).mode & 0o777).toBe(0o755);
    // the supervisor got the socket folder: its forwarder runs and its key is the gateway's derivation of this start's key
    expect(fs.readFileSync(path.join(run, 'ai-files', 'ai.key'), 'utf8')).toBe(`${aiKeyOf(ep.key)}\n`);
    expect(fs.statSync(path.join(run, 'ai-files', 'ai.key')).mode & 0o777).toBe(0o600);
    // a new start, a new key (the folder stays)
    await w.stopWorkspace(7, 'test');
    expect(fs.lstatSync(path.join(run, 'ai')).isDirectory()).toBe(true);
    const again = await w.ensureWorkspace(ensureReq());
    expect(fs.readFileSync(path.join(run, 'ai-files', 'ai.key'), 'utf8')).toBe(`${aiKeyOf(again.key)}\n`);
  });

  it.skipIf(!LINUX)('Linux: (halugraph AI) the supervisor gets --ai-listen 127.0.0.1:0 --ai-socket <run>/ai/gemini.sock --ai-dir <run>/ai-files; no Gemini, Google or dev variable of the gateway reaches it', async () => {
    const w = await make({ env: { ...process.env, GEMINI_API_KEY: 'g-not-passed', GOOGLE_API_KEY: 'go-not-passed', GOOGLE_GENERATIVE_AI_API_KEY: 'gg-not-passed', GOOGLE_CLOUD_PROJECT: 'proj-not-passed', HALUGRAPH_DEV_GEMINI: 'dev-not-passed', HALUGRAPH_DEV_SESSION_KEY: 'secret-session-key' } });
    await w.ensureWorkspace(ensureReq());
    const run = path.join(dir, 'data dir ä', 'run', '7');
    const [pid] = pidsMentioning(path.join(run, 'workspace.key'));
    const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    const at = argv.indexOf('--ai-listen');
    expect(at).toBeGreaterThan(0);
    expect(argv.slice(at, at + 6)).toEqual(['--ai-listen', '127.0.0.1:0', '--ai-socket', path.join(run, 'ai', 'gemini.sock'), '--ai-dir', path.join(run, 'ai-files')]);
    const environ = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
    expect(environ.filter((e) => /GEMINI|^GOOGLE_|^HALUGRAPH_DEV_/.test(e))).toEqual([]);
    expect(environ.join('\n')).not.toMatch(/not-passed|secret-session-key/);
  });

  it('stopWorkspace ends the supervisor and removes its key; the next start has a new key', async () => {
    const w = await make();
    const first = await w.ensureWorkspace(ensureReq());
    const keyFile = path.join(dir, 'data dir ä', 'run', '7', 'workspace.key');
    const pids = pidsMentioning(keyFile);
    await w.stopWorkspace(7, 'test');
    expect(await w.status()).toEqual([]);
    expect(fs.existsSync(keyFile)).toBe(false);
    expect(pids.filter(pidAlive)).toEqual([]);
    await expect(get(first.port, '/control/projects', first.key)).rejects.toThrow();
    const second = await w.ensureWorkspace(ensureReq());
    expect(second.key).not.toBe(first.key);
    await w.stopWorkspace(7, 'test');
    await w.stopWorkspace(7, 'again'); // idempotent
  });

  it('two users get two homes, two keys and two ports; stopAll ends both', async () => {
    const w = await make();
    const [a, b] = await Promise.all([w.ensureWorkspace(ensureReq(7, 'artist')), w.ensureWorkspace(ensureReq(8, 'other'))]);
    expect(a.port).not.toBe(b.port);
    expect(a.key).not.toBe(b.key);
    expect((await get(a.port, '/control/projects', b.key)).status).toBe(403);
    expect((await w.status()).map((r) => r.user).sort()).toEqual([7, 8]);
    await w.stopAll('shutdown');
    expect(await w.status()).toEqual([]);
  });

  it('auth: password: the supervisor gets --public-host, so a password user\'s ~/.gitconfig (<login>@<public host>, spec §13.4) is there at its start — before any project is made', async () => {
    const w = await make({ config: config({ auth: 'password', github: INERT_GITHUB, publicUrl: 'http://Hlg.Localhost:37701' }), githubApp: undefined });
    const PW_USER = 2 ** 50 + 7;
    const ep = await w.ensureWorkspace({ ...ensureReq(PW_USER, 'alice'), seq: 7 });
    const home = path.join(dir, 'data dir ä', 'homes', String(PW_USER));
    // written by the supervisor's start, before any project start told it the public origin
    const gitconfig = fs.readFileSync(path.join(home, '.gitconfig'), 'utf8');
    expect(gitconfig).toMatch(/email = alice@hlg\.localhost$/m);
    expect(gitconfig).not.toMatch(/noreply|halugraph@localhost/);
    // so the first project, made from the dashboard (never started yet), already commits as alice
    const made = await post(ep.port, '/control/projects', ep.key, { slug: 'first-song' });
    expect(made.status, JSON.stringify(made.json)).toBe(200);
    const head = execFileSync('git', ['log', '-1', '--format=%an <%ae>|%cn <%ce>'], { cwd: path.join(home, 'projects', 'first-song'), encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: home, GIT_CONFIG_NOSYSTEM: '1' } }).trim();
    expect(head).toBe('An Artist <alice@hlg.localhost>|An Artist <alice@hlg.localhost>');
    if (LINUX) {
      const [pid] = pidsMentioning(path.join(dir, 'data dir ä', 'run', String(PW_USER), 'workspace.key'));
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      expect(argv.slice(argv.indexOf('--public-host'), argv.indexOf('--public-host') + 2)).toEqual(['--public-host', 'hlg.localhost']);
    }
  });

  it.skipIf(!LINUX)('Linux: auth: github passes no --public-host (a GitHub user\'s email is the noreply address)', async () => {
    const w = await make();
    await w.ensureWorkspace(ensureReq());
    const [pid] = pidsMentioning(path.join(dir, 'data dir ä', 'run', '7', 'workspace.key'));
    expect(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')).not.toContain('--public-host');
  });

  it.skipIf(!LINUX)('Linux: a UV_THREADPOOL_SIZE of the gateway (halugraph-cloud dev sets 8) never reaches a workspace (its terminals would make 8 pool threads per Node program)', async () => {
    const w = await make({ env: { ...process.env, UV_THREADPOOL_SIZE: '8' } });
    await w.ensureWorkspace(ensureReq());
    const [pid] = pidsMentioning(path.join(dir, 'data dir ä', 'run', '7', 'workspace.key'));
    expect(fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter((e) => e.startsWith('UV_THREADPOOL_SIZE='))).toEqual([]);
  });

  it('refuses invalid requests', async () => {
    const w = await make();
    await expect(w.ensureWorkspace({ ...ensureReq(), login: '../evil' })).rejects.toThrow(/invalid/);
    await expect(w.ensureWorkspace({ ...ensureReq(), user: 0 })).rejects.toThrow(/invalid/);
    await expect(w.ensureWorkspace({ ...ensureReq(), limits: { ...ensureReq().limits, maxRunningProjects: 0 } })).rejects.toThrow(/limits/);
    await expect(w.ensureWorkspace({ ...ensureReq(), limits: { ...ensureReq().limits, maxRunningProjects: 1.5 } })).rejects.toThrow(/limits/);
    expect(await w.status()).toEqual([]);
  });

  it('a supervisor that never gets ready is killed and reported', async () => {
    const hang = path.join(dir, 'hang.mjs');
    await fsp.writeFile(hang, 'setInterval(() => {}, 1000);');
    const w = await make({ command: () => ({ command: process.execPath, args: [hang, 'workspace'], env: {} }), readyTimeoutMs: 300 });
    await expect(w.ensureWorkspace(ensureReq())).rejects.toThrow(/did not start/);
    expect(await w.status()).toEqual([]);
    expect(await waitFor(() => pidsMentioning(hang).length === 0)).toBe(true);
  });

  it('usage walks the home (null before it exists), at most every 10 minutes', async () => {
    const w = await make();
    expect(await w.usage(7)).toBeNull();
    await w.ensureWorkspace(ensureReq());
    const u = await w.usage(7);
    expect(u).toMatchObject({ bytesTotal: 1024 ** 3, inodesTotal: 1024 ** 3 / 8192 });
    expect(u!.bytesUsed).toBeGreaterThan(0);
    expect(u!.inodesUsed).toBeGreaterThan(1);
    await fsp.writeFile(path.join(dir, 'data dir ä', 'homes', '7', 'big'), Buffer.alloc(512 * 1024, 1));
    expect((await w.usage(7))!.bytesUsed).toBe(u!.bytesUsed);
    now += 10 * 60_000 + 1;
    expect((await w.usage(7))!.bytesUsed).toBeGreaterThanOrEqual(u!.bytesUsed + 512 * 1024);
    await w.grow(7, 100); // a no-op
    expect(await w.firewallCheck()).toEqual({ ok: true, missing: [] });
    expect(await w.ping()).toEqual({ version: '0.1.0-test' });
  });

  describe('jobs (spec §13.8)', () => {
    const job = (over: Partial<JobRequest> = {}): JobRequest => ({ user: 7, seq: 7, kind: 'push', installationId: 5, repoId: 6, fullName: 'owner/repo', branch: 'main', userToken: 'user-token-ok', ...over });

    it('push: verified, the installation token only on stdin, the bundle after it; revoked and cleaned up', async () => {
      const w = await make();
      const r = await w.job(job(), Readable.from([Buffer.from('BUNDLE-BYTES')]));
      expect(r.outcome).toEqual({ ok: true, old: null, new: 'c'.repeat(40) });
      expect(w.app.calls).toEqual(['verify 7 5 6', 'token 5 6 write']);
      const [rec] = jobRecords();
      expect(rec.req).toEqual({ token: 'ghs_installationTOKEN123', gitUrl: 'http://127.0.0.1:9', repo: 'owner/repo', branch: 'main', kind: 'push', insecureHttp: true });
      expect(Buffer.from(rec.input, 'base64').toString()).toBe('BUNDLE-BYTES');
      expect(rec.argv).toEqual(['job', '--work-dir', rec.workDir]);
      expect(rec.workDirExists).toBe(true);
      expect(JSON.stringify(rec.env)).not.toContain('ghs_installationTOKEN123');
      for (const secret of ['secret-session-key', 'secret-pem', 'secret-gh']) expect(JSON.stringify(rec.env)).not.toContain(secret);
      expect(await waitFor(() => w.app.revoked.length === 1)).toBe(true);
      expect(w.app.revoked).toEqual(['ghs_installationTOKEN123']);
      expect(await waitFor(() => !fs.existsSync(rec.workDir))).toBe(true);
    });
    it('push as a new branch: sourceBranch goes on the job line (only when given)', async () => {
      const w = await make();
      const r = await w.job(job({ branch: 'halugraph/20261001-1230', sourceBranch: 'feature/ä' }), Readable.from([Buffer.from('B')]));
      expect(r.outcome).toEqual({ ok: true, old: null, new: 'c'.repeat(40) });
      expect(await waitFor(() => w.app.revoked.length === 1)).toBe(true);
      await w.job(job(), Readable.from([Buffer.from('B')]));
      const [asNew, plain] = jobRecords();
      expect(asNew.req).toEqual({ token: 'ghs_installationTOKEN123', gitUrl: 'http://127.0.0.1:9', repo: 'owner/repo', branch: 'halugraph/20261001-1230', sourceBranch: 'feature/ä', kind: 'push', insecureHttp: true });
      expect(plain.req).not.toHaveProperty('sourceBranch');
    });
    it('pull / import: the bundle comes back as a stream; import may name no branch', async () => {
      const w = await make();
      const pull = await w.job(job({ kind: 'pull', branch: 'feature/ä' }), null);
      expect(pull.outcome).toMatchObject({ ok: true, new: 'd'.repeat(40) });
      expect((await collect(pull.bundle!)).toString()).toBe('# v2 git bundle\npulled bytes for feature/ä');
      expect(await waitFor(() => w.app.revoked.length === 1)).toBe(true); // the job is over (one job per user at a time)
      const imp = await w.job(job({ kind: 'import', branch: '' }), null);
      // JobOutcome.branch: the default branch the job found
      expect(imp.outcome).toEqual({ ok: true, new: 'd'.repeat(40), branch: 'trunk' });
      expect((await collect(imp.bundle!)).toString()).toContain('pulled bytes for');
      expect(await waitFor(() => w.app.revoked.length === 2)).toBe(true);
      // a job that names no branch for an import of '' is a failure; its bundle is dropped, the job cleaned up
      const none = await w.job(job({ kind: 'import', branch: '', repoId: 67 }), null);
      expect(none).toEqual({ outcome: { ok: false, code: 'failed', error: expect.stringMatching(/branch/) } });
      expect(await waitFor(() => w.app.revoked.length === 3)).toBe(true);
      expect(await waitFor(() => jobRecords().every((r) => !fs.existsSync(r.workDir)))).toBe(true);
      // spec §13.8 step 4: contents:read for pull and import (never a write token outside a push)
      expect(w.app.calls.filter((c) => c.startsWith('token '))).toEqual(['token 5 6 read', 'token 5 6 read', 'token 5 67 read']);
    });
    it('a failed verification never starts a job or mints a token', async () => {
      const w = await make();
      const r = await w.job(job({ userToken: 'stale' }), Readable.from([Buffer.from('x')]));
      expect(r.outcome).toEqual({ ok: false, code: 'auth-required', error: 'the GitHub authorization expired' });
      expect(w.app.calls).toEqual(['verify 7 5 6']);
      expect(jobRecords()).toEqual([]);
    });
    it('refuses bad requests and a second job of the same user (busy)', async () => {
      const w = await make();
      for (const bad of [
        job({ branch: '-f' }),
        job({ branch: 'x:y' }),
        job({ kind: 'push', branch: '' }),
        job({ user: 0 }),
        job({ kind: 'nope' as 'push' }),
        job({ sourceBranch: '+main' }),
        job({ sourceBranch: '' }),
        job({ kind: 'pull', sourceBranch: 'main' }),
      ]) {
        expect((await w.job(bad, Readable.from([]))).outcome.ok).toBe(false);
      }
      expect((await w.job(job(), null)).outcome).toMatchObject({ ok: false, code: 'failed' });
      const first = w.job(job({ kind: 'pull', repoId: 66 }), null); // hangs until killed
      await waitFor(() => jobRecords().length === 1);
      expect((await w.job(job({ kind: 'pull' }), null)).outcome).toMatchObject({ ok: false, code: 'busy' });
      expect(w.app.calls.filter((c) => c.startsWith('verify'))).toHaveLength(1);
      void first;
    });
    it('auth: password: no GitHub App — every job answers not-configured; the App key is never read, nothing is started', async () => {
      // a GitHub App given anyway is not used either (password mode has no jobs, spec §13.3, §13.8)
      for (const githubApp of [undefined, fakeApp()]) {
        let keyReads = 0;
        const env = new Proxy({ ...process.env, [DEV_APP_KEY_ENV]: 'secret-pem' } as NodeJS.ProcessEnv, {
          get(t, k) {
            if (k === DEV_APP_KEY_ENV) keyReads++;
            return t[k as string];
          },
        });
        const w = await make({ config: config({ auth: 'password', github: { ...INERT_GITHUB } }), githubApp, env });
        let destroyed = false;
        const input = new Readable({ read() {} });
        input.on('close', () => (destroyed = true));
        for (const [r, i] of [[job(), input], [job({ kind: 'pull' }), null], [job({ kind: 'import', branch: '' }), null]] as const) {
          const err = await w.job(r, i).catch((e: Error) => e);
          expect(err).toBeInstanceOf(WsdError);
          expect(err).toMatchObject({ code: 'not-configured', message: expect.stringMatching(/password/) });
        }
        expect(await waitFor(() => destroyed)).toBe(true);
        expect(jobRecords()).toEqual([]);
        expect(githubApp?.calls ?? []).toEqual([]);
        expect(keyReads).toBe(0);
        await w.shutdown();
        wsd = null;
      }
    });
    it('an abort signal kills a running job', async () => {
      const w = await make();
      const ac = new AbortController();
      const p = w.job(job({ kind: 'pull', repoId: 66 }), null, ac.signal);
      await waitFor(() => jobRecords().length === 1);
      ac.abort();
      expect((await p).outcome).toMatchObject({ ok: false });
      expect(await waitFor(() => pidsMentioning('fake-job.mjs').length === 0)).toBe(true);
    });
  });

  it('shutdown stops every workspace and job; nothing is left running', async () => {
    const w = await make();
    w.app.revokeDelayMs = 500;
    await w.ensureWorkspace(ensureReq(7));
    await w.ensureWorkspace(ensureReq(8, 'other'));
    void w.job({ user: 9, seq: 9, kind: 'pull', installationId: 1, repoId: 66, fullName: 'owner/hang', branch: 'main', userToken: 'user-token-ok' }, null);
    await waitFor(() => jobRecords().length === 1);
    const [rec] = jobRecords();
    expect(fs.existsSync(rec.workDir)).toBe(true);
    await w.shutdown();
    // the job's folder (outside `dir`) and its token are cleaned up before shutdown() resolves
    expect(fs.existsSync(rec.workDir)).toBe(false);
    expect(w.app.revoked).toEqual(['ghs_installationTOKEN123']);
    if (LINUX) expect(await waitFor(() => pidsMentioning(dir).length === 0)).toBe(true);
    await expect(w.ensureWorkspace(ensureReq())).rejects.toThrow(/shutting down/);
  });

  const CLI = path.join(REPO, 'src', 'cloud', 'cli.ts');
  it.skipIf(!fs.existsSync(CLI))('through the real launcher (cloudCommand → bin/halugraph-cloud.js → src/cloud/cli.ts): a workspace, a real project server, stop (skipped only while the gateway area’s cli.ts is missing)', async () => {
    const { createSupervisorClient } = await import('../workspace/client');
    const w = await make({ command: undefined });
    const e = await w.ensureWorkspace(ensureReq());
    const c = createSupervisorClient({ host: e.host, port: e.port, key: e.key });
    await c.create({ slug: 'via-cli', name: 'Via CLI' });
    const started = await c.start('via-cli', {
      hosted: { publicUrl: 'http://hlg.localhost:1/artist/via-cli/', basePath: '/artist/via-cli', storageScope: '7.abcdefabcdef', login: 'artist', project: 'via-cli', dashboardUrl: 'http://hlg.localhost:1/artist/', signInUrl: 'http://hlg.localhost:1/_/auth/login', version: '0.1.0-test' },
      previewBaseUrl: 'http://abcdefghijklmnop.hlgpv.localhost:1/preview/',
      publicOrigin: 'http://hlg.localhost:1',
      maxAttachmentMb: 10,
      codexSandbox: 'none',
    });
    expect(started).toMatchObject({ slug: 'via-cli', running: true });
    expect((await c.activity()).projects.map((p) => p.slug)).toEqual(['via-cli']);
    await w.stopWorkspace(7, 'test');
    if (LINUX) expect(await waitFor(() => pidsMentioning(dir).length === 0, 15_000)).toBe(true);
  }, 120_000);

  it('the supervisor ends when the gateway process dies (its stdin pipe)', async () => {
    const commandsFile = path.join(dir, 'gateway.mjs');
    await commands(); // writes launch-supervisor.mjs
    await fsp.writeFile(
      commandsFile,
      `import { register } from ${JSON.stringify(TSX_API)};
register();
const { createLocalWsd } = await import(${JSON.stringify(LOCAL_TS)});
const launcher = ${JSON.stringify(path.join(dir, 'launch-supervisor.mjs'))};
const cfg = JSON.parse(process.argv[2]);
const wsd = createLocalWsd({ config: cfg, clock: { now: () => Date.now() }, log: () => {}, command: (sub) => ({ command: process.execPath, args: [launcher, ...sub], env: {} }) });
const e = await wsd.ensureWorkspace(JSON.parse(process.argv[3]));
console.log(JSON.stringify({ port: e.port }));
setInterval(() => {}, 1000);
`,
    );
    const gateway = spawnNodeWatched([commandsFile, JSON.stringify(config()), JSON.stringify(ensureReq())], { cwd: dir });
    try {
      const { value } = await readJsonLine(gateway.stdout!, { timeoutMs: 60_000 });
      expect(value.port).toBeGreaterThan(0);
      const keyFile = path.join(dir, 'data dir ä', 'run', '7', 'workspace.key');
      const supervisors = pidsMentioning(keyFile);
      if (LINUX) expect(supervisors.length).toBeGreaterThan(0);
      gateway.kill('SIGKILL');
      expect(await waitFor(() => supervisors.every((p) => !pidAlive(p)), 15_000)).toBe(true);
    } finally {
      gateway.kill('SIGKILL');
    }
  });
});


