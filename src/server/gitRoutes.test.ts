/**
 * Push, pull and the git routes (spec §5.4, §13.8 "Local mode") against real repositories in temp folders:
 * a freshly initialized project, bare remotes, a second clone that moves the remote ahead. Every path has a
 * space and Unicode in it. Covers: GitRemoteInfo, adding remotes (accepted / refused URLs, credentials
 * stripped), push (new branch, up to date, rejected → pull and merge → push, as a new branch, never forced),
 * pull (fast-forward, nothing new, conflict → abort with the tree unchanged, dirty tree), a nested project, the
 * one-operation-at-a-time rule, operations kept 1 h, the 10 min timeout killing the tree, a credential failure
 * that never prompts, and hosted mode (the `github` remote-tracking ref, a bundle pull from a loopback peer with
 * fsck).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import type { GitOperation, GitPullResult, GitPushResult, GitRemoteInfo } from '../shared/api';
import type { HostedInfo, ProjectInfo } from '../shared/types';
import { HALUGRAPH_VERSION } from '../shared/version';
import { AgentBridge } from './bridge';
import { CompileManager } from './compiles';
import { Git } from './git';
import { GitRemoteService, isLoopbackPeer, OPERATION_KEEP_MS } from './gitRoutes';
import { createApp } from './http';
import { initProject } from './init';
import { HeadTracker } from './state';
import { ProjectStore } from './store';
import { pidAlive } from './terminal/killTree';
import { removeTree } from './testSpawn';

const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

let env: NodeJS.ProcessEnv;
beforeAll(async () => {
  const home = await tmp('hlg-gitroutes-home-');
  const cfg = path.join(home, 'gitconfig');
  await fsp.writeFile(cfg, '');
  env = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: home, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_SSH_COMMAND', 'GIT_SSH']) delete env[k];
});

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c().catch(() => undefined)));
});
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
});

/** git with the test environment and a fixed identity (the "other person" pushing to the remote). */
function g(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Other Ü', '-c', 'user.email=other@example.com', ...args], { cwd, env, encoding: 'utf8' });
}

function posix(p: string): string {
  return p.replace(/\\/g, '/');
}

const HOSTED: HostedInfo = {
  publicUrl: 'https://halugraph.example/ada/my-synth/',
  basePath: '/ada/my-synth',
  storageScope: '1.p1',
  login: 'ada',
  project: 'my-synth',
  dashboardUrl: 'https://halugraph.example/ada/',
  signInUrl: 'https://halugraph.example/_/auth/login?return=%2Fada%2Fmy-synth%2F',
  version: HALUGRAPH_VERSION,
};

interface Harness {
  root: string;
  base: string;
  service: GitRemoteService;
  store: ProjectStore;
  api: ReturnType<typeof request>;
  /** A bare remote (not yet added). */
  remote: string;
  head(): string;
  /** Wait for an operation to end. */
  finish(op: GitOperation): Promise<GitOperation>;
  info(): Promise<GitRemoteInfo>;
}

interface HarnessOptions {
  hosted?: boolean;
  timeoutMs?: number;
  now?: () => number;
  nested?: boolean;
  extraEnv?: NodeJS.ProcessEnv;
}

async function harness(opts: HarnessOptions = {}): Promise<Harness> {
  const base = await tmp('hlg git ✨ ');
  let root: string;
  if (opts.nested) {
    const outer = path.join(base, 'outer repo ü');
    await fsp.mkdir(outer, { recursive: true });
    g(outer, 'init', '--quiet', '--initial-branch=main');
    await fsp.writeFile(path.join(outer, 'README.md'), 'outer\n');
    g(outer, 'add', '-A');
    g(outer, 'commit', '--quiet', '-m', 'outer');
    root = path.join(outer, 'sub project ✨');
  } else {
    root = path.join(base, 'my project ü');
  }
  const runEnv = { ...env, ...opts.extraEnv };
  await initProject(root, { name: 'Git ✨', git: { env: runEnv } });
  if (opts.nested) {
    // init leaves an enclosing repository alone (no commit, spec §2.2): the user's first commit
    g(path.dirname(root), 'add', '-A');
    g(path.dirname(root), 'commit', '--quiet', '-m', 'add the project');
  }
  const remote = path.join(base, 'remote repo ✨.git');
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', remote], { env });
  const git = new Git(root, { env: runEnv });
  const store = new ProjectStore(root);
  const compiles = new CompileManager(root, store, git);
  await compiles.load();
  const bridge = new AgentBridge({ root });
  const head = new HeadTracker(git);
  await head.refresh();
  const service = new GitRemoteService({ root, store, git: { env: runEnv }, hosted: opts.hosted ? HOSTED : undefined, timeoutMs: opts.timeoutMs, now: opts.now, onChange: () => void head.refresh() });
  let port = 0;
  const info = (): ProjectInfo => ({ root, hlg: { halugraph: HALUGRAPH_VERSION, name: 'Git ✨', description: '', main: 'main' }, version: HALUGRAPH_VERSION, url: `http://127.0.0.1:${port}/`, previewBaseUrl: 'http://127.0.0.1:1/preview/', socket: null, pid: process.pid });
  const app = createApp({ root, store, git, compiles, bridge, info, uiDir: null, onShutdown: () => undefined, head, security: { host: '127.0.0.1', port: () => port }, gitRemote: service });
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as { port: number }).port;
  const api = request(server);
  closers.push(async () => {
    await service.close();
    await compiles.close();
    bridge.dispose();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const h: Harness = {
    root,
    base,
    service,
    store,
    api,
    remote,
    head: () => g(root, 'rev-parse', 'HEAD').trim(),
    async finish(op) {
      const deadline = Date.now() + 60_000;
      let cur = op;
      while (cur.state === 'running') {
        if (Date.now() > deadline) throw new Error(`operation ${op.id} still running`);
        await new Promise((r) => setTimeout(r, 40));
        const res = await api.get(`/api/git/operations/${op.id}`);
        expect(res.status).toBe(200);
        cur = res.body as GitOperation;
      }
      return cur;
    },
    async info() {
      const res = await api.get('/api/git/remote');
      expect(res.status).toBe(200);
      return res.body as GitRemoteInfo;
    },
  };
  return h;
}

async function addOrigin(h: Harness, url = h.remote): Promise<void> {
  const res = await h.api.post('/api/git/remote').send({ url });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function push(h: Harness, body: object = {}): Promise<GitOperation> {
  const res = await h.api.post('/api/git/push').send(body);
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  expect(res.body).toMatchObject({ kind: 'push', state: 'running' });
  return h.finish(res.body as GitOperation);
}

async function pull(h: Harness, body: object = {}): Promise<GitOperation> {
  const res = await h.api.post('/api/git/pull').send(body);
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  expect(res.body).toMatchObject({ kind: 'pull', state: 'running' });
  return h.finish(res.body as GitOperation);
}

/** A second clone of the remote that commits `file` = `content` and pushes it. */
async function otherPushes(h: Harness, file: string, content: string, branch = 'main'): Promise<string> {
  const other = path.join(h.base, `other clone ✨ ${Math.random().toString(16).slice(2, 8)}`);
  g(h.base, 'clone', '--quiet', h.remote, other);
  g(other, 'checkout', '--quiet', branch);
  await fsp.mkdir(path.dirname(path.join(other, file)), { recursive: true });
  await fsp.writeFile(path.join(other, file), content);
  g(other, 'add', '-A');
  g(other, 'commit', '--quiet', '-m', `other: ${file}`);
  g(other, 'push', '--quiet', 'origin', branch);
  return g(other, 'rev-parse', 'HEAD').trim();
}

async function commitLocal(h: Harness, file: string, content: string): Promise<string> {
  await fsp.mkdir(path.dirname(path.join(h.root, file)), { recursive: true });
  await fsp.writeFile(path.join(h.root, file), content);
  g(h.root, 'add', '-A', '--', '.');
  g(h.root, 'commit', '--quiet', '-m', `local: ${file}`);
  return h.head();
}

// ---------------------------------------------------------------------------

describe('GET /api/git/remote', () => {
  it('a fresh project: branch, head, its own repository, no remote', async () => {
    const h = await harness();
    const info = await h.info();
    expect(info).toEqual({ branch: 'main', head: h.head(), repoRoot: posix(h.root), nested: false, remote: null, url: null, upstream: null, ahead: null, behind: null, uncommitted: 0 });
  });

  it('counts uncommitted files (tracked changes and untracked files)', async () => {
    const h = await harness();
    await fsp.appendFile(path.join(h.root, 'graphs', 'main.yml'), '# changed\n');
    await fsp.writeFile(path.join(h.root, 'notes ✨.txt'), 'x');
    expect((await h.info()).uncommitted).toBe(2);
  });

  it('a nested project reports the enclosing repository', async () => {
    const h = await harness({ nested: true });
    const info = await h.info();
    expect(info.nested).toBe(true);
    expect(info.repoRoot).toBe(posix(path.dirname(h.root)));
  });

  it('a detached HEAD has no branch', async () => {
    const h = await harness();
    g(h.root, 'checkout', '--quiet', '--detach');
    const info = await h.info();
    expect(info.branch).toBeNull();
    expect(info.head).toBe(h.head());
  });
});

describe('POST /api/git/remote', () => {
  it('adds origin (an absolute path with spaces and Unicode) and reports it', async () => {
    const h = await harness();
    const res = await h.api.post('/api/git/remote').send({ url: h.remote });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ remote: 'origin', url: h.remote, upstream: null });
    expect(g(h.root, 'remote', 'get-url', 'origin').trim()).toBe(h.remote);
  });

  it('a name of its own; the same name twice → 409', async () => {
    const h = await harness();
    expect((await h.api.post('/api/git/remote').send({ url: h.remote, name: 'backup' })).status).toBe(200);
    const again = await h.api.post('/api/git/remote').send({ url: h.remote, name: 'backup' });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatch(/backup/);
    // without origin and without an upstream there is no remote to push to
    expect((await h.info()).remote).toBeNull();
  });

  it('credentials stay in .git/config but never come back', async () => {
    const h = await harness();
    const res = await h.api.post('/api/git/remote').send({ url: 'https://ada:s3cret@example.invalid/x.git' });
    expect(res.status).toBe(200);
    expect(res.body.url).toBe('https://example.invalid/x.git');
    expect(JSON.stringify(await h.info())).not.toMatch(/s3cret/);
  });

  it.each([
    ['ext::sh -c touch% x', 400],
    ['fd::3', 400],
    ['-uhelp', 400],
    ['relative/remote.git', 400],
    ['git://example.com/x.git', 400],
    ['https://example.com/a\nb', 400],
  ])('refuses %j', async (url, status) => {
    const h = await harness();
    const res = await h.api.post('/api/git/remote').send({ url });
    expect(res.status).toBe(status);
    expect(res.body.hint).toBeTruthy();
    expect(g(h.root, 'remote').trim()).toBe('');
  });

  it.each([
    ['https://github.com/ada/synth.git'],
    ['http://intranet.invalid/x.git'],
    ['ssh://git@example.invalid/x.git'],
    ['git@example.invalid:ada/x.git'],
    ['file:///srv/git/x.git'],
  ])('accepts %s', async (url) => {
    const h = await harness();
    const res = await h.api.post('/api/git/remote').send({ url });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.remote).toBe('origin');
  });

  it('bad bodies → 400; bad names → 400', async () => {
    const h = await harness();
    expect((await h.api.post('/api/git/remote').send({})).status).toBe(400);
    expect((await h.api.post('/api/git/remote').send({ url: 42 })).status).toBe(400);
    expect((await h.api.post('/api/git/remote').send([h.remote])).status).toBe(400);
    expect((await h.api.post('/api/git/remote').send({ url: h.remote, name: '-f' })).status).toBe(400);
    expect((await h.api.post('/api/git/remote').send({ url: h.remote, name: 'a b' })).status).toBe(400);
  });

  it('hosted mode: local mode only → 409 no-target', async () => {
    const h = await harness({ hosted: true });
    const res = await h.api.post('/api/git/remote').send({ url: h.remote });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('no-target');
    expect(res.body.hint).toContain(HOSTED.dashboardUrl);
  });
});

describe('POST /api/git/push', () => {
  it('no remote → 409 no-remote', async () => {
    const h = await harness();
    const res = await h.api.post('/api/git/push').send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('no-remote');
    expect(res.body.hint).toBeTruthy();
  });

  it('a detached HEAD → 409 detached-head', async () => {
    const h = await harness();
    await addOrigin(h);
    g(h.root, 'checkout', '--quiet', '--detach');
    const res = await h.api.post('/api/git/push').send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('detached-head');
  });

  it('first push: a new branch with -u; then up to date; then a fast-forward with full shas', async () => {
    const h = await harness();
    await addOrigin(h);
    const first = await push(h);
    expect(first.state).toBe('done');
    expect(first.endedAt).toBeTruthy();
    const r1 = first.result as GitPushResult;
    expect(r1).toMatchObject({ pushed: true, remote: 'origin', branch: 'main', from: null, to: h.head() });
    expect(g(h.root, 'rev-parse', `--git-dir`).length).toBeGreaterThan(0);
    expect(execFileSync('git', ['--git-dir', h.remote, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).trim()).toBe(h.head());
    let info = await h.info();
    expect(info).toMatchObject({ remote: 'origin', upstream: 'origin/main', ahead: 0, behind: 0 });
    expect(info.lastPush).toMatchObject({ pushed: true, branch: 'main', to: h.head() });

    const again = await push(h);
    expect(again.result).toMatchObject({ pushed: false, from: h.head(), to: h.head() });

    const before = h.head();
    const after = await commitLocal(h, 'graphs/extra ✨.yml', 'description: x\nnodes: []\n');
    expect((await h.info()).ahead).toBe(1);
    const third = await push(h);
    expect(third.result).toMatchObject({ pushed: true, from: before, to: after });
    info = await h.info();
    expect(info.ahead).toBe(0);
  });

  it('rejected (the remote moved) → never forced; pull and merge; then the push goes through', async () => {
    const h = await harness();
    await addOrigin(h);
    await push(h);
    const theirs = await otherPushes(h, 'their file ✨.txt', 'theirs\n');
    const mine = await commitLocal(h, 'my file ü.txt', 'mine\n');
    const rejected = await push(h);
    expect(rejected.state).toBe('failed');
    expect(rejected.error).toMatchObject({ code: 'rejected' });
    expect(rejected.error!.hint).toMatch(/pull/i);
    expect(execFileSync('git', ['--git-dir', h.remote, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).trim()).toBe(theirs);

    const pulled = await pull(h);
    expect(pulled.state, JSON.stringify(pulled.error)).toBe('done');
    const pr = pulled.result as GitPullResult;
    expect(pr).toMatchObject({ merged: true, fastForward: false, head: h.head() });
    expect(g(h.root, 'rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ')).toHaveLength(3);
    expect(fs.readFileSync(path.join(h.root, 'their file ✨.txt'), 'utf8')).toBe('theirs\n');
    expect(g(h.root, 'merge-base', '--is-ancestor', mine, 'HEAD')).toBe('');

    const ok = await push(h);
    expect(ok.state).toBe('done');
    expect(ok.result).toMatchObject({ pushed: true, from: theirs, to: h.head() });
  });

  it('as a new branch: halugraph/<yyyymmdd-hhmm> from the clock; the upstream stays', async () => {
    const at = Date.UTC(2026, 9, 1, 7, 5);
    const h = await harness({ now: () => at });
    await addOrigin(h);
    await push(h);
    await otherPushes(h, 'theirs.txt', 'x\n');
    await commitLocal(h, 'mine.txt', 'y\n');
    expect((await push(h)).error?.code).toBe('rejected');
    const op = await push(h, { asNewBranch: true });
    expect(op.state).toBe('done');
    expect(op.result).toMatchObject({ pushed: true, branch: 'halugraph/20261001-0705', from: null, to: h.head() });
    expect(execFileSync('git', ['--git-dir', h.remote, 'rev-parse', 'refs/heads/halugraph/20261001-0705'], { env, encoding: 'utf8' }).trim()).toBe(h.head());
    expect((await h.info()).upstream).toBe('origin/main');
  });

  it('bad bodies → 400', async () => {
    const h = await harness();
    await addOrigin(h);
    expect((await h.api.post('/api/git/push').send({ asNewBranch: 'yes' })).status).toBe(400);
    expect((await h.api.post('/api/git/push').send([1])).status).toBe(400);
  });

  it('a credential failure never prompts: auth-failed with a hint, quickly', async () => {
    // a remote that asks for a login (401) — git must not wait for a password
    const server = http.createServer((_req, res) => {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"', 'Content-Type': 'text/plain' });
      res.end('login');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    closers.push(() => new Promise<void>((r) => server.close(() => r())));
    const h = await harness();
    await addOrigin(h, `http://127.0.0.1:${(server.address() as { port: number }).port}/ada/x.git`);
    const started = Date.now();
    const op = await push(h);
    expect(op.state).toBe('failed');
    expect(op.error?.code).toBe('auth-failed');
    expect(op.error?.hint).toMatch(/credential/i);
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it('a nested project pushes the enclosing repository', async () => {
    const h = await harness({ nested: true });
    await addOrigin(h);
    const op = await push(h);
    expect(op.state).toBe('done');
    const files = execFileSync('git', ['-c', 'core.quotepath=false', '--git-dir', h.remote, 'ls-tree', '-r', '--name-only', 'main'], { env, encoding: 'utf8' });
    expect(files).toContain('README.md');
    expect(files).toContain('sub project ✨/.hlg');
  });
});

describe('POST /api/git/pull', () => {
  it('fast-forward; then nothing new', async () => {
    const h = await harness();
    await addOrigin(h);
    await push(h);
    const theirs = await otherPushes(h, 'graphs/theirs ✨.yml', 'description: t\nnodes: []\n');
    const op = await pull(h);
    expect(op.state, JSON.stringify(op.error)).toBe('done');
    expect(op.result).toEqual({ merged: true, fastForward: true, head: theirs });
    expect(h.head()).toBe(theirs);
    expect(await h.info()).toMatchObject({ ahead: 0, behind: 0 });
    const again = await pull(h);
    expect(again.result).toEqual({ merged: false, fastForward: false, head: theirs });
  });

  it('a conflict → merge --abort; the tree, HEAD and the file stay as they were', async () => {
    const h = await harness();
    await addOrigin(h);
    await push(h);
    await otherPushes(h, 'song ✨.txt', 'their line\n');
    const mine = await commitLocal(h, 'song ✨.txt', 'my line\n');
    const op = await pull(h);
    expect(op.state).toBe('failed');
    expect(op.error?.code).toBe('merge-conflict');
    expect(op.error?.hint).toBeTruthy();
    expect(h.head()).toBe(mine);
    expect(fs.readFileSync(path.join(h.root, 'song ✨.txt'), 'utf8')).toBe('my line\n');
    expect(g(h.root, 'status', '--porcelain')).toBe('');
    expect(fs.existsSync(path.join(h.root, '.git', 'MERGE_HEAD'))).toBe(false);
  });

  it('a dirty tree → 409 dirty (untracked files alone are fine)', async () => {
    const h = await harness();
    await addOrigin(h);
    await push(h);
    await fsp.appendFile(path.join(h.root, 'graphs', 'main.yml'), '# unsaved\n');
    const res = await h.api.post('/api/git/pull').send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('dirty');
    g(h.root, 'checkout', '--', '.');
    await fsp.writeFile(path.join(h.root, 'loose ✨.txt'), 'untracked');
    expect((await pull(h)).state).toBe('done');
  });

  it('pull waits for a running save (the store’s save lock) and saves wait for the pull', async () => {
    const h = await harness();
    await addOrigin(h);
    await push(h);
    await otherPushes(h, 'theirs.txt', 'x\n');
    let release!: () => void;
    const held = h.store.withSaveLock(() => new Promise<void>((r) => (release = r)));
    const res = await h.api.post('/api/git/pull').send({});
    expect(res.status).toBe(202);
    await new Promise((r) => setTimeout(r, 300));
    expect((await h.api.get(`/api/git/operations/${res.body.id}`)).body.state).toBe('running');
    expect(fs.existsSync(path.join(h.root, 'theirs.txt'))).toBe(false);
    release();
    await held;
    expect((await h.finish(res.body as GitOperation)).state).toBe('done');
  });

  it('no remote → 409 no-remote; bad bodies → 400', async () => {
    const h = await harness();
    expect((await h.api.post('/api/git/pull').send({})).body.code).toBe('no-remote');
    expect((await h.api.post('/api/git/pull').send([1])).status).toBe(400);
  });

  it('a bundle outside hosted mode → 400 (even a real bundle from a loopback peer)', async () => {
    const h = await harness();
    await addOrigin(h);
    const bundle = path.join(h.base, 'real ✨.bundle');
    g(h.root, 'bundle', 'create', bundle, 'refs/heads/main');
    const res = await h.api.post('/api/git/pull').send({ bundle, branch: 'main' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/cloud/);
  });
});

describe('one operation at a time; operations; timeout', () => {
  /** An ssh command that never answers (a node script with a sleeping child); records both pids. */
  async function hangingSsh(dir: string): Promise<{ env: NodeJS.ProcessEnv; pids(): Promise<number[]> }> {
    const pidFile = path.join(dir, 'pids ✨.txt');
    const script = path.join(dir, 'hang ssh ✨.mjs');
    await fsp.writeFile(
      script,
      `import { spawn } from 'node:child_process';
import fs from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, process.pid + ' ' + child.pid);
setInterval(() => {}, 1000);
`,
    );
    return {
      env: { GIT_SSH_COMMAND: `'${posix(process.execPath)}' '${posix(script)}'` },
      async pids() {
        const deadline = Date.now() + 10_000;
        while (!fs.existsSync(pidFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
        return (await fsp.readFile(pidFile, 'utf8')).trim().split(' ').map(Number);
      },
    };
  }

  it('busy while one runs; close() ends it (failed) and its process tree', async () => {
    const dir = await tmp('hlg-gitroutes-busy-');
    const ssh = await hangingSsh(dir);
    const h = await harness({ extraEnv: ssh.env });
    await addOrigin(h, 'ssh://example.invalid/x.git');
    const first = await h.api.post('/api/git/push').send({});
    expect(first.status).toBe(202);
    const pids = await ssh.pids();
    const second = await h.api.post('/api/git/pull').send({});
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('busy');
    await h.service.close();
    const op = h.service.operation(first.body.id);
    expect(op.state).toBe('failed');
    const deadline = Date.now() + 5000;
    while (pids.some(pidAlive) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(pids.filter(pidAlive)).toEqual([]);
  }, 40_000);

  it('close() right after a push was accepted: it waits for it, and no git starts afterwards', async () => {
    const dir = await tmp('hlg-gitroutes-close-early-');
    const ssh = await hangingSsh(dir);
    const h = await harness({ extraEnv: ssh.env });
    await addOrigin(h, 'ssh://example.invalid/x.git');
    const accepted = h.service.push({}); // the slot is taken synchronously; the checks are still running
    await h.service.close(); // must wait for that operation
    const op = h.service.operation((await accepted).id);
    expect(op.state).toBe('failed');
    expect(op.error?.message).toMatch(/shutting down/);
    await new Promise((r) => setTimeout(r, 500));
    expect(fs.readdirSync(dir).filter((f) => f.startsWith('pids'))).toEqual([]); // the ssh command never ran
    await expect(h.service.push({})).rejects.toMatchObject({ status: 503 });
  }, 40_000);

  it('the timeout fails the operation with "timeout" and kills git, ssh and its child', async () => {
    const dir = await tmp('hlg-gitroutes-timeout-');
    const ssh = await hangingSsh(dir);
    const h = await harness({ extraEnv: ssh.env, timeoutMs: 2500 });
    await addOrigin(h, 'ssh://example.invalid/x.git');
    const res = await h.api.post('/api/git/push').send({});
    const pids = await ssh.pids();
    const op = await h.finish(res.body as GitOperation);
    expect(op.state).toBe('failed');
    expect(op.error?.code).toBe('timeout');
    const deadline = Date.now() + 5000;
    while (pids.some(pidAlive) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(pids.filter(pidAlive)).toEqual([]);
    // the slot is free again
    expect((await h.api.post('/api/git/push').send({})).status).toBe(202);
  }, 40_000);

  it('at most maxOperations are remembered: the oldest finished one goes first', async () => {
    const dir = await tmp('hlg gitroutes cap ✨ ');
    g(dir, 'init', '--quiet', '--initial-branch=main');
    await fsp.writeFile(path.join(dir, 'a.txt'), 'a');
    g(dir, 'add', '-A');
    g(dir, 'commit', '--quiet', '-m', 'a');
    g(dir, 'remote', 'add', 'origin', path.join(dir, 'missing remote ✨.git'));
    const service = new GitRemoteService({ root: dir, store: new ProjectStore(dir), git: { env }, maxOperations: 2 });
    closers.push(() => service.close());
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const op = await service.push({});
      ids.push(op.id);
      const deadline = Date.now() + 30_000;
      while (service.operation(op.id).state === 'running' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30));
      expect(service.operation(op.id).state).toBe('failed');
    }
    await service.push({}).then((op) => ids.push(op.id)); // the 4th claims a slot: prune runs
    expect(() => service.operation(ids[0])).toThrow(/unknown git operation/);
    expect(() => service.operation(ids[1])).toThrow(/unknown git operation/);
    expect(service.operation(ids[2]).state).toBe('failed');
  }, 60_000);

  it('operations are kept 1 h after they end; unknown / malformed ids → 404', async () => {
    let now = Date.UTC(2026, 9, 1, 12, 0);
    const h = await harness({ now: () => now });
    await addOrigin(h);
    const op = await push(h);
    expect((await h.api.get(`/api/git/operations/${op.id}`)).status).toBe(200);
    now += OPERATION_KEEP_MS - 1;
    expect((await h.api.get(`/api/git/operations/${op.id}`)).status).toBe(200);
    now += 2;
    const gone = await h.api.get(`/api/git/operations/${op.id}`);
    expect(gone.status).toBe(404);
    expect(gone.body.hint).toBeTruthy();
    expect((await h.api.get('/api/git/operations/nope')).status).toBe(404);
    expect((await h.api.get('/api/git/operations/..%2f..%2fx')).status).toBe(404);
  });
});

describe('hosted mode', () => {
  /** A bundle of `branch` from a repository that shares the project's history and adds `file`. */
  async function bundleFrom(h: Harness, file: string, content: string, opts: { corrupt?: boolean } = {}): Promise<string> {
    const src = path.join(h.base, `bundle src ✨ ${Math.random().toString(16).slice(2, 8)}`);
    g(h.base, 'clone', '--quiet', '--no-local', h.root, src);
    if (opts.corrupt) {
      // a commit whose author line has no valid date: fsck refuses it (badDate)
      const tree = g(src, 'rev-parse', 'HEAD^{tree}').trim();
      const parent = g(src, 'rev-parse', 'HEAD').trim();
      const body = `tree ${tree}\nparent ${parent}\nauthor Bad <bad@example.com> notadate +0000\ncommitter Bad <bad@example.com> 1700000000 +0000\n\nbad\n`;
      const obj = path.join(src, 'bad-commit.txt');
      await fsp.writeFile(obj, body);
      const sha = g(src, 'hash-object', '-t', 'commit', '--literally', '-w', obj).trim();
      g(src, 'update-ref', 'refs/heads/main', sha);
    } else {
      await fsp.writeFile(path.join(src, file), content);
      g(src, 'add', '-A');
      g(src, 'commit', '--quiet', '-m', `bundle: ${file}`);
    }
    const bundle = path.join(h.base, `in ✨ ${Math.random().toString(16).slice(2, 8)}.bundle`);
    g(src, 'bundle', 'create', bundle, 'refs/heads/main');
    return bundle;
  }

  it('reports the github remote-tracking ref as remote "github"', async () => {
    const h = await harness({ hosted: true });
    expect((await h.info()).remote).toBeNull();
    g(h.root, 'update-ref', 'refs/remotes/github/main', 'HEAD');
    const info = await h.info();
    expect(info).toMatchObject({ remote: 'github', upstream: 'github/main', url: null, ahead: 0, behind: 0 });
    await commitLocal(h, 'x.txt', 'x');
    expect((await h.info()).ahead).toBe(1);
  });

  it('a bundle from a loopback peer: fetched with fsck into refs/remotes/github/<b>, then merged', async () => {
    const h = await harness({ hosted: true });
    const bundle = await bundleFrom(h, 'from github ✨.txt', 'gh\n');
    const op = await pull(h, { bundle, branch: 'main' });
    expect(op.state, JSON.stringify(op.error)).toBe('done');
    expect(op.result).toMatchObject({ merged: true, fastForward: true, head: h.head() });
    expect(fs.readFileSync(path.join(h.root, 'from github ✨.txt'), 'utf8')).toBe('gh\n');
    expect(g(h.root, 'rev-parse', 'refs/remotes/github/main').trim()).toBe(h.head());
    expect(await h.info()).toMatchObject({ remote: 'github', upstream: 'github/main', behind: 0 });
  });

  it('a bundle with a corrupt object is refused; nothing changes', async () => {
    const h = await harness({ hosted: true });
    const before = h.head();
    const bundle = await bundleFrom(h, '', '', { corrupt: true });
    const op = await pull(h, { bundle, branch: 'main' });
    expect(op.state).toBe('failed');
    expect(h.head()).toBe(before);
    expect(() => g(h.root, 'rev-parse', '--verify', '--quiet', 'refs/remotes/github/main')).toThrow();
  });

  it.each([['x:main'], ['+main'], ['-f'], [''], ['a b']])('branch %j → 400', async (branch) => {
    const h = await harness({ hosted: true });
    const bundle = await bundleFrom(h, 'x.txt', 'x');
    const res = await h.api.post('/api/git/pull').send({ bundle, branch });
    expect(res.status).toBe(400);
  });

  it('a relative, missing or non-file bundle path → 400; bundle without branch → 400', async () => {
    const h = await harness({ hosted: true });
    expect((await h.api.post('/api/git/pull').send({ bundle: 'x.bundle', branch: 'main' })).status).toBe(400);
    expect((await h.api.post('/api/git/pull').send({ bundle: path.join(h.base, 'missing.bundle'), branch: 'main' })).status).toBe(400);
    expect((await h.api.post('/api/git/pull').send({ bundle: h.base, branch: 'main' })).status).toBe(400);
    expect((await h.api.post('/api/git/pull').send({ bundle: path.join(h.base, 'x.bundle') })).status).toBe(400);
  });

  it('from a peer that is not loopback → 403', async () => {
    const h = await harness({ hosted: true });
    const bundle = await bundleFrom(h, 'x.txt', 'x');
    await expect(h.service.pull({ bundle, branch: 'main' }, { loopback: false })).rejects.toMatchObject({ status: 403 });
  });

  it('push / pull without a real remote → 409 no-target', async () => {
    const h = await harness({ hosted: true });
    g(h.root, 'update-ref', 'refs/remotes/github/main', 'HEAD');
    for (const route of ['/api/git/push', '/api/git/pull']) {
      const res = await h.api.post(route).send({});
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('no-target');
    }
  });
});

describe('isLoopbackPeer (fails closed)', () => {
  const tcp = (remoteAddress: string | undefined) => ({ socket: { remoteAddress, server: { address: () => ({ port: 1, address: '127.0.0.1', family: 'IPv4' }) } } }) as never;
  it.each([
    ['127.0.0.1', true],
    ['127.8.9.1', true],
    ['::1', true],
    ['::ffff:127.0.0.1', true],
    ['10.0.0.1', false],
    ['::ffff:10.0.0.1', false],
    ['192.168.1.1', false],
    ['localhost', false],
    ['', false],
    [undefined, false],
  ])('%s → %s', (addr, ok) => {
    expect(isLoopbackPeer(tcp(addr))).toBe(ok);
  });
  it('the agent socket / a pipe is not a TCP peer (whatever address it claims)', () => {
    expect(isLoopbackPeer({ socket: { remoteAddress: undefined, server: { address: () => '/tmp/x.sock' } } } as never)).toBe(false);
    expect(isLoopbackPeer({ socket: { remoteAddress: '127.0.0.1', server: { address: () => '\\\\.\\pipe\\halugraph-x' } } } as never)).toBe(false);
    expect(isLoopbackPeer({ socket: { remoteAddress: '127.0.0.1', server: null } } as never)).toBe(false);
    expect(isLoopbackPeer({ socket: {} } as never)).toBe(false);
  });
});

describe('no repository', () => {
  it('no-git for push and pull; the info says so', async () => {
    const dir = await tmp('hlg no git ✨ ');
    const store = new ProjectStore(dir);
    const service = new GitRemoteService({ root: dir, store, git: { env } });
    closers.push(() => service.close());
    expect(await service.info()).toMatchObject({ branch: null, head: null, repoRoot: null, nested: false, remote: null, uncommitted: 0 });
    await expect(service.push({})).rejects.toMatchObject({ status: 409, code: 'no-git' });
    await expect(service.pull({}, { loopback: true })).rejects.toMatchObject({ status: 409, code: 'no-git' });
    await expect(service.addRemote({ url: path.join(dir, 'x.git') })).rejects.toMatchObject({ status: 409, code: 'no-git' });
  });

  it('a repository without commits: nothing-to-push', async () => {
    const dir = await tmp('hlg empty repo ✨ ');
    g(dir, 'init', '--quiet', '--initial-branch=main');
    const store = new ProjectStore(dir);
    const service = new GitRemoteService({ root: dir, store, git: { env } });
    closers.push(() => service.close());
    g(dir, 'remote', 'add', 'origin', '/srv/none.git');
    expect(await service.info()).toMatchObject({ branch: 'main', head: null, remote: 'origin', ahead: null });
    await expect(service.push({})).rejects.toMatchObject({ status: 409, code: 'nothing-to-push' });
  });
});
