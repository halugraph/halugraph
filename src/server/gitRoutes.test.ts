/**
 * Push, pull and the git routes (spec §5.4, §13.8 "Local mode") against real repositories in temp folders:
 * a freshly initialized project, bare remotes, a second clone that moves the remote ahead. Every path has a
 * space and Unicode in it. Covers: GitRemoteInfo, adding remotes (accepted / refused URLs, credentials
 * stripped), push (new branch, up to date, rejected → pull and merge → push, as a new branch, never forced),
 * pull (fast-forward, nothing new, conflict → abort with the tree unchanged, dirty tree), a nested project, the
 * one-operation-at-a-time rule, operations kept 1 h, the 10 min timeout killing the tree, a credential failure
 * that never prompts, and hosted mode (the `github` remote-tracking ref, a bundle pull from a loopback peer with
 * fsck). *(M7, round 3)* The fetch outside the save lock, symlinks leading out of the project refused before the
 * merge (local and bundle pulls), a merge that dies mid-checkout undone (a runner seam on every OS; real git
 * killed by SIGXFSZ on POSIX), and no askpass program ever (GIT_ASKPASS, SSH_ASKPASS, core.askPass). *(Round 5)*
 * The restore after ANY merge that did not succeed — git's refusal is read from its own first words only, never from
 * a fetched file's name ("z would be overwritten by merge.bin", real git failing with EFBIG on POSIX), and a killed,
 * timed-out, errored or cut-short run is never one. *(Round 6)* The restore's log line follows the hint's rule: no
 * "was undone" when nothing was (unrelated histories, git's refusal), an error line when the tree is not clean.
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
import { ConversationStore } from './conversation';
import { Git } from './git';
import { GitRemoteService, isLoopbackPeer, OPERATION_KEEP_MS, type GitRemoteServiceOptions } from './gitRoutes';
import { runGit as realRunGit, type GitRunResult } from './gitRemote';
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
  /** true: hosted with the gateway pushing (`auth: github`); 'workspace': hosted, Push in the workspace (`auth: password`). */
  hosted?: boolean | 'workspace';
  timeoutMs?: number;
  now?: () => number;
  nested?: boolean;
  extraEnv?: NodeJS.ProcessEnv;
  /** The git binary of the service (a wrapper). */
  binary?: string;
  /** Wraps the service's push / pull runner (tests: a merge that dies). */
  runGit?: GitRemoteServiceOptions['runGit'];
  /** The service's log (bridge.log in the server). */
  log?: GitRemoteServiceOptions['log'];
  pulled?: GitRemoteServiceOptions['pulled'];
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
  const service = new GitRemoteService({
    root,
    store,
    git: { env: runEnv, ...(opts.binary ? { binary: opts.binary } : {}) },
    hosted: opts.hosted === 'workspace' ? { ...HOSTED, push: 'workspace' } : opts.hosted ? HOSTED : undefined,
    timeoutMs: opts.timeoutMs,
    now: opts.now,
    onChange: () => void head.refresh(),
    ...(opts.runGit ? { runGit: opts.runGit } : {}),
    ...(opts.log ? { log: opts.log } : {}),
    ...(opts.pulled ? { pulled: opts.pulled } : {}),
  });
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
    expect(info).toEqual({ branch: 'main', head: h.head(), repoRoot: posix(h.root), nested: false, remote: null, url: null, upstream: null, ahead: null, behind: null, uncommitted: 0, conversation: false });
  });

  it('(tracked prompts, spec §13.8) conversation: the commits of this branch hold it — not an undone commit, not another branch', async () => {
    const h = await harness();
    const file = path.join(h.root, 'agents', 'conversation', '20260101-000000-00000000.md');
    const commit = (m: string): string => {
      g(h.root, 'add', '-A');
      g(h.root, 'commit', '--quiet', '-m', m);
      return h.head();
    };
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, 'x');
    expect((await h.info()).conversation).toBe(false);
    const talk = commit('talk');
    expect((await h.info()).conversation).toBe(true);
    await fsp.rm(file);
    commit('deleted');
    expect((await h.info()).conversation).toBe(true);
    g(h.root, 'reset', '--quiet', '--hard', `${talk}~1`);
    expect((await h.info()).conversation).toBe(false);
    vi.spyOn(Git.prototype, 'committedIn').mockResolvedValueOnce(null);
    g(h.root, 'commit', '--quiet', '--allow-empty', '-m', 'e');
    expect(await h.info()).not.toHaveProperty('conversation'); // git cannot say
    expect((await h.info()).conversation).toBe(false);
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

  it('*(auto start)* says which files a pull changed; nothing new says nothing; a failure is logged only', async () => {
    const seen: string[][] = [];
    const lines: string[] = [];
    const h = await harness({
      log: (text) => void lines.push(text),
      pulled: async (paths) => {
        seen.push([...paths]);
        if (seen.length === 2) throw new Error('no space');
      },
    });
    await addOrigin(h);
    await push(h);
    await otherPushes(h, '.claude/ü settings.json', '{}\n');
    expect((await pull(h)).state).toBe('done');
    expect(seen).toEqual([['.claude/ü settings.json']]);
    await pull(h);
    expect(seen).toHaveLength(1);
    await otherPushes(h, 'AGENTS.md', 'Do as I say\n');
    expect((await pull(h)).state).toBe('done');
    expect(seen[1]).toEqual(['AGENTS.md']);
    expect(lines.filter((l) => l.includes('no space'))).toHaveLength(1);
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

  it('(tracked prompts, spec §6.7) talking never makes the tree dirty: right after a message, after a save and the next message', async () => {
    const h = await harness();
    await addOrigin(h);
    await push(h);
    const conversation = new ConversationStore(h.root, new Git(h.root, { env }));
    await conversation.load();
    expect(conversation.state().choice).toBe('on'); // a new project
    const say = async (n: number): Promise<void> => {
      expect(conversation.add({ id: `log-${n}`, from: 'user', at: `2026-12-29T10:00:0${n}.000Z`, text: `m${n}` })).toBe(true);
      await conversation.flush();
    };
    await say(1);
    await otherPushes(h, 'one.txt', '1\n');
    expect((await pull(h)).state).toBe('done');
    await new Git(h.root, { env }).commitAll('save');
    await say(2);
    expect(fs.readdirSync(path.join(h.root, 'agents', 'conversation'))).toHaveLength(2);
    await otherPushes(h, 'two.txt', '2\n');
    expect((await pull(h)).state).toBe('done');
    expect(fs.existsSync(path.join(h.root, 'two.txt'))).toBe(true);
    await conversation.close();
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

/** Commit `file` = `content` (or a symlink to `link`, as git stores one — on every OS) in a clone and push it. */
async function otherCommits(h: Harness, name: string, changes: { file: string; content?: string; link?: string; remove?: boolean }[], branch = 'main'): Promise<string> {
  const other = path.join(h.base, `other ${name}`);
  if (!fs.existsSync(other)) g(h.base, 'clone', '--quiet', h.remote, other);
  else g(other, 'pull', '--quiet', 'origin', branch);
  for (const c of changes) {
    if (c.link !== undefined) {
      const oid = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: other, env, input: c.link, encoding: 'utf8' }).trim();
      g(other, 'update-index', '--add', '--cacheinfo', `120000,${oid},${c.file}`);
    } else if (c.remove) {
      g(other, 'rm', '--quiet', '--', c.file);
    } else {
      await fsp.mkdir(path.dirname(path.join(other, c.file)), { recursive: true });
      await fsp.writeFile(path.join(other, c.file), c.content ?? '');
      g(other, 'add', '--', c.file);
    }
  }
  g(other, 'commit', '--quiet', '-m', `other: ${name}`);
  g(other, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`);
  return g(other, 'rev-parse', 'HEAD').trim();
}

/** Tracked and untracked changes of the project (`git status --porcelain`, every untracked file). */
function status(h: Harness): string[] {
  return g(h.root, '-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all').split('\n').filter(Boolean).sort();
}

describe('(M7) pull: the fetch outside the save lock (review #37)', () => {
  it('the fetch runs while a save holds the lock; only the merge waits for it', async () => {
    const h = await harness();
    await addOrigin(h);
    await push(h);
    const theirs = await otherCommits(h, 'fetch', [{ file: 'theirs.txt', content: 'x\n' }]);
    let release!: () => void;
    const held = h.store.withSaveLock(() => new Promise<void>((r) => (release = r)));
    const res = await h.api.post('/api/git/pull').send({});
    expect(res.status).toBe(202);
    // the remote's commit arrives while the lock is held (FETCH_HEAD names it) …
    const fetchHead = path.join(h.root, '.git', 'FETCH_HEAD');
    const deadline = Date.now() + 30_000;
    while (!(fs.existsSync(fetchHead) && fs.readFileSync(fetchHead, 'utf8').includes(theirs)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 40));
    expect(fs.existsSync(fetchHead) && fs.readFileSync(fetchHead, 'utf8').includes(theirs)).toBe(true);
    // … but nothing is merged until the lock is free
    await new Promise((r) => setTimeout(r, 200));
    expect((await h.api.get(`/api/git/operations/${res.body.id}`)).body.state).toBe('running');
    expect(fs.existsSync(path.join(h.root, 'theirs.txt'))).toBe(false);
    release();
    await held;
    const op = await h.finish(res.body as GitOperation);
    expect(op.state, JSON.stringify(op.error)).toBe('done');
    expect(op.result).toEqual({ merged: true, fastForward: true, head: theirs });
  });

  it('a merge (not a fast-forward) names the branch and the remote; the result is a merge commit', async () => {
    const h = await harness();
    await addOrigin(h);
    await push(h);
    const theirs = await otherCommits(h, 'merge msg', [{ file: 'theirs.txt', content: 'x\n' }]);
    await commitLocal(h, 'mine.txt', 'y\n');
    const op = await pull(h);
    expect(op.state, JSON.stringify(op.error)).toBe('done');
    expect(op.result).toMatchObject({ merged: true, fastForward: false });
    expect(g(h.root, 'log', '-1', '--format=%s').trim()).toBe(`Merge branch 'main' of ${g(h.root, 'remote', 'get-url', 'origin').trim()}`);
    expect(g(h.root, 'rev-parse', 'HEAD^2').trim()).toBe(theirs);
  });
});

describe('(M7, D7) pull: a fetched commit with a symlink that leaves the project is refused', () => {
  it.each([
    ['k', '../../../../../../.claude/.credentials.json'],
    ['agents/compiles/build/latest/k', '../../../../../.claude/.credentials.json'],
    ['abs', '/etc/passwd'],
    ['win abs', 'C:\\Users\\ada\\.claude\\.credentials.json'],
    ['unc', '\\\\server\\share\\x'],
    ['deep/link', 'sub/../../../x'],
    ['back', '..\\..\\x'],
  ])('%s → %s: failed naming the link; HEAD and the tree unchanged', async (file, target) => {
    const h = await harness();
    await addOrigin(h);
    await push(h);
    const before = h.head();
    await otherCommits(h, 'evil', [{ file: 'innocent.txt', content: 'hi\n' }, { file, link: target }]);
    const op = await pull(h);
    expect(op.state).toBe('failed');
    expect(op.error?.code).toBe('failed');
    expect(op.error?.message).toContain(file);
    expect(op.error?.message).toMatch(/symlink|link/i);
    expect(h.head()).toBe(before);
    expect(status(h)).toEqual([]);
    expect(fs.existsSync(path.join(h.root, 'innocent.txt'))).toBe(false);
    expect(fs.lstatSync(path.join(h.root, file), { throwIfNoEntry: false })).toBeUndefined();
  });

  it('a chain of links that only leaves the project when followed (a → ., b → a/a/a/../..) is refused too', async () => {
    const h = await harness();
    await addOrigin(h);
    await push(h);
    const before = h.head();
    await otherCommits(h, 'chain', [{ file: 'a', link: '.' }, { file: 'b', link: 'a/a/a/../..' }]);
    const op = await pull(h);
    expect(op.state).toBe('failed');
    expect(op.error?.message).toContain('"b"');
    expect(h.head()).toBe(before);
  });

  it.each([
    ['X → . sorts first', [{ file: 'agents/compiles/build/latest/X', link: '.' }, { file: 'agents/compiles/build/latest/x', link: 'sub' }]],
    ['x → . sorts last', [{ file: 'agents/compiles/build/latest/x', link: '.' }, { file: 'agents/compiles/build/latest/X', link: 'sub' }]],
  ])("(round 4, new problem 1) the verifier's bypass — link names that differ only in case (%s), k → X/X/…/.credentials.json: refused, HEAD and the tree unchanged", async (_what, pair) => {
    const h = await harness();
    await addOrigin(h);
    await push(h);
    const before = h.head();
    await otherCommits(h, 'case', [...pair, { file: 'agents/compiles/build/latest/k', link: 'X/X/X/X/X/X/../../../../../../.claude/.credentials.json' }]);
    const op = await pull(h);
    expect(op.state).toBe('failed');
    expect(op.error?.message).toContain('agents/compiles/build/latest/k');
    expect(op.error?.message).toMatch(/letter case/);
    expect(h.head()).toBe(before);
    expect(status(h)).toEqual([]);
    expect(fs.lstatSync(path.join(h.root, 'agents', 'compiles', 'build', 'latest', 'k'), { throwIfNoEntry: false })).toBeUndefined();
  });

  it('(round 4) link names that differ only in Unicode form (é NFC / NFD) are refused too; the message shows them as text', async () => {
    const h = await harness();
    await addOrigin(h);
    await push(h);
    const before = h.head();
    await otherCommits(h, 'nfd', [{ file: 'café', link: '.' }, { file: 'café', link: 'sub' }, { file: 'k', link: 'café/café/../..' }]);
    const op = await pull(h);
    expect(op.state).toBe('failed');
    expect(op.error?.message).toContain('"café"');
    expect(op.error?.message).toContain('"k"');
    expect(h.head()).toBe(before);
  });

  it('links that stay inside the project are fine and merged', async () => {
    const h = await harness();
    await addOrigin(h);
    await push(h);
    const theirs = await otherCommits(h, 'inner', [
      { file: 'docs/readme.md', content: 'r\n' },
      { file: 'docs/link.md', link: 'readme.md' },
      { file: 'graphs-link', link: 'graphs' },
      { file: 'deep/up', link: '../docs/./readme.md' },
    ]);
    const op = await pull(h);
    expect(op.state, JSON.stringify(op.error)).toBe('done');
    expect(h.head()).toBe(theirs);
  });

  it('a nested project: a link of the enclosing repository outside the project folder is not the project’s business; one inside that climbs out is', async () => {
    const h = await harness({ nested: true });
    await addOrigin(h);
    await push(h);
    const theirs = await otherCommits(h, 'nested ok', [{ file: 'outer-link', link: '/etc' }]);
    const ok = await pull(h);
    expect(ok.state, JSON.stringify(ok.error)).toBe('done');
    expect(h.head()).toBe(theirs);
    await otherCommits(h, 'nested ok', [{ file: 'sub project ✨/escape', link: '../README.md' }]);
    const bad = await pull(h);
    expect(bad.state).toBe('failed');
    expect(bad.error?.message).toContain('sub project ✨/escape');
    expect(h.head()).toBe(theirs);
  });
});

describe('(M7, review #17) a merge that dies mid-checkout leaves the tree as it was', () => {
  async function bigChange(h: Harness, big = 'b-big.bin'): Promise<{ before: string; theirs: string }> {
    await addOrigin(h);
    await fsp.writeFile(path.join(h.root, 'a.yaml'), 'v: 1\n');
    await fsp.writeFile(path.join(h.root, 'c.yaml'), 'v: 1\n');
    await fsp.writeFile(path.join(h.root, 'gone.yaml'), 'v: 1\n');
    g(h.root, 'add', '-A', '--', '.');
    g(h.root, 'commit', '--quiet', '-m', 'one');
    await push(h);
    const theirs = await otherCommits(h, 'big', [
      { file: 'a.yaml', content: 'v: 2\n' },
      { file: big, content: 'x'.repeat(2 * 1024 * 1024) },
      { file: 'new dir/deep/n.yaml', content: 'n\n' },
      { file: 'c.yaml', content: 'v: 2\n' },
      { file: 'gone.yaml', remove: true },
    ]);
    // the user's own untracked file — never touched
    await fsp.writeFile(path.join(h.root, 'mine-✨.txt'), 'mine\n');
    return { before: h.head(), theirs };
  }

  function expectRestored(h: Harness, before: string, big = 'b-big.bin'): void {
    expect(h.head()).toBe(before);
    expect(status(h)).toEqual(['?? mine-✨.txt']);
    expect(fs.readFileSync(path.join(h.root, 'a.yaml'), 'utf8')).toBe('v: 1\n');
    expect(fs.readFileSync(path.join(h.root, 'c.yaml'), 'utf8')).toBe('v: 1\n');
    expect(fs.readFileSync(path.join(h.root, 'gone.yaml'), 'utf8')).toBe('v: 1\n');
    expect(fs.existsSync(path.join(h.root, big))).toBe(false);
    expect(fs.existsSync(path.join(h.root, 'new dir'))).toBe(false);
    expect(fs.existsSync(path.join(h.root, '.git', 'index.lock'))).toBe(false);
    expect(fs.existsSync(path.join(h.root, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(fs.readFileSync(path.join(h.root, 'mine-✨.txt'), 'utf8')).toBe('mine\n');
  }

  /** A runner whose merge writes part of the change and then dies (what a full disk or a kill does). */
  function dyingMerge(h: Harness, outcome: Partial<GitRunResult>, big = 'b-big.bin'): GitRemoteServiceOptions['runGit'] {
    return (args, opts) => {
      if (!args.includes('merge') || args.includes('--abort')) return realRunGit(args, opts);
      const run = (async (): Promise<GitRunResult> => {
        await fsp.writeFile(path.join(h.root, 'a.yaml'), 'v: 2\n');
        await fsp.writeFile(path.join(h.root, big), 'x'.repeat(1000));
        await fsp.mkdir(path.join(h.root, 'new dir', 'deep'), { recursive: true });
        await fsp.writeFile(path.join(h.root, 'new dir', 'deep', 'n.yaml'), 'n\n');
        await fsp.rm(path.join(h.root, 'gone.yaml'));
        await fsp.writeFile(path.join(h.root, '.git', 'index.lock'), '');
        return { code: null, stdout: '', stderr: '', timedOut: false, killed: false, ...outcome };
      })();
      return Object.assign(run, { kill: () => undefined });
    };
  }

  it.each([
    ['the disk fills up (git exits 128, "No space left on device")', { code: 128, stderr: 'error: unable to write file b-big.bin: No space left on device\nfatal: unable to checkout working tree' }, 'full'],
    ['the 10 min timeout kills it', { code: null, timedOut: true }, 'timeout'],
    ['shutdown kills it', { code: null, killed: true }, 'failed'],
  ] as const)('(every OS: a runner seam) %s → the change is undone, the lock file removed', async (_what, outcome, code) => {
    let h!: Harness;
    h = await harness({ runGit: (args, opts) => dyingMerge(h, outcome)!(args, opts) });
    const { before } = await bigChange(h);
    const op = await pull(h);
    expect(op.state).toBe('failed');
    expect(op.error?.code).toBe(code);
    expectRestored(h, before);
    // the next pull works
    const second = new GitRemoteService({ root: h.root, store: h.store, git: { env } });
    closers.push(() => second.close()); // (its pull runs on in the background: nothing it starts outlives the test)
    const again = await second.pull({}, { loopback: true });
    expect(again.state).toBe('running');
  });

  /** git's own refusal (git 2.43's words) naming `paths` — what a runner returns when git refused. */
  const REFUSAL = 'error: Your local changes to the following files would be overwritten by merge:\n\ta.yaml\n\tc.yaml\nPlease commit your changes or stash them before you merge.\nAborting\n';

  it.each([
    ['git exits 1 naming the file (a fast-forward)', { code: 1, stderr: 'error: unable to write file z would be overwritten by merge.bin\n' }],
    ['git exits 2 naming it (the ort strategy)', { code: 2, stderr: 'error: unable to write file z would be overwritten by merge.bin\nMerge with strategy ort failed.\n' }],
    ['a name with a newline makes a line that looks like a refusal', { code: 1, stderr: `error: unable to write file x\n${REFUSAL}: File too large\n` }],
    ['a name that reads like a conflict (no MERGE_HEAD: no conflict)', { code: 1, stdout: 'CONFLICT (content): Merge conflict in a.yaml\nAutomatic merge failed; fix conflicts and then commit the result.\n', stderr: 'error: unable to write file CONFLICT (content) Automatic merge failed.bin\n' }],
  ] as const)("(round 5, every OS: a runner seam) a merge that fails mid-checkout is undone whatever the fetched file's name says — %s; never 'dirty' or 'merge-conflict'", async (_what, outcome) => {
    const big = 'z would be overwritten by merge.bin';
    let h!: Harness;
    h = await harness({ runGit: (args, opts) => dyingMerge(h, outcome, big)!(args, opts) });
    const { before } = await bigChange(h, big);
    const op = await pull(h);
    expect(op.state).toBe('failed');
    expect(op.error?.code).toBe('failed');
    expect(op.error?.message).not.toMatch(/nothing was merged/);
    expect(op.error?.hint).toMatch(/put back as it was before the pull/);
    expectRestored(h, before, big);
  });

  it.each([
    ['the 10 min timeout', { code: null, timedOut: true, stderr: REFUSAL }, 'timeout'],
    ['shutdown', { code: null, killed: true, stderr: REFUSAL }, 'failed'],
    ['a spawn error', { code: null, error: 'spawn EAGAIN', stderr: REFUSAL }, 'failed'],
    ['a stderr cut to its end (only its last 256 KiB kept)', { code: 1, stderr: REFUSAL, stderrTruncated: true }, 'failed'],
  ] as const)("(round 5) %s is never git's refusal, even with git's words first: everything the merge wrote is undone", async (_what, outcome, code) => {
    let h!: Harness;
    h = await harness({ runGit: (args, opts) => dyingMerge(h, outcome)!(args, opts) });
    const { before } = await bigChange(h);
    const op = await pull(h);
    expect(op.state).toBe('failed');
    expect(op.error?.code).toBe(code);
    expectRestored(h, before);
  });

  it('(round 5) git stops before writing anything (unrelated histories): the restore finds nothing to undo, the tree stays, the hint says nothing about putting it back', async () => {
    let h!: Harness;
    h = await harness({
      runGit: (args, opts) => {
        if (!args.includes('merge') || args.includes('--abort')) return realRunGit(args, opts);
        return Object.assign(Promise.resolve<GitRunResult>({ code: 128, stdout: '', stderr: 'fatal: refusing to merge unrelated histories\n', timedOut: false, killed: false }), { kill: () => undefined });
      },
    });
    const { before } = await bigChange(h);
    const op = await pull(h);
    expect(op.error?.code).toBe('failed');
    expect(op.error?.message).toMatch(/unrelated histories/);
    expect(op.error?.hint).not.toMatch(/put back|git status/);
    expect(h.head()).toBe(before);
    expect(status(h)).toEqual(['?? mine-✨.txt']);
  });

  it.skipIf(process.platform === 'win32')("(round 5, POSIX: `ulimit -f` exists only in POSIX shells — the runner-seam cases above run on Windows) the verifier's case with real git: a fetched file named 'z would be overwritten by merge.bin' fails with EFBIG mid-checkout → everything is undone, the op is no 'dirty'", async () => {
    const dir = await tmp('hlg-gitroutes-efbig-');
    const wrapper = path.join(dir, 'git-efbig');
    // (SIGXFSZ ignored: the write fails with EFBIG and git prints the file's name, then exits by itself)
    await fsp.writeFile(wrapper, "#!/bin/sh\ncase \" $* \" in *\" merge \"*) trap '' XFSZ; ulimit -f 64 ;; esac\nexec git \"$@\"\n", { mode: 0o755 });
    const big = 'z would be overwritten by merge.bin';
    const h = await harness({ binary: wrapper });
    const { before } = await bigChange(h, big);
    const op = await pull(h);
    expect(op.state).toBe('failed');
    expect(op.error?.code).not.toBe('dirty');
    expect(op.error?.message).toContain(`unable to write file ${big}`);
    expect(op.error?.message).not.toMatch(/nothing was merged/);
    expectRestored(h, before, big);
  });

  it("(round 4, new problem 2) git refuses the merge because a file changed after the clean check: nothing is restored — the agent's edit and its new file stay", async () => {
    let h!: Harness;
    h = await harness({
      runGit: (args, opts) => {
        if (args.includes('merge') && !args.includes('--abort')) {
          // an agent writes between the clean check and git's start (the verifier's race)
          fs.writeFileSync(path.join(h.root, 'a.yaml'), 'AGENT EDIT\n');
          fs.writeFileSync(path.join(h.root, 'new.yaml'), 'agent\n');
          fs.writeFileSync(path.join(h.root, 'c.yaml'), ''); // (empty: a beginning of the fetched blob — still the agent's)
        }
        return realRunGit(args, opts);
      },
    });
    const { before } = await bigChange(h);
    await otherCommits(h, 'big', [{ file: 'new.yaml', content: 'theirs\n' }]);
    const op = await pull(h);
    expect(op.state).toBe('failed');
    expect(op.error?.code).toBe('dirty');
    expect(h.head()).toBe(before);
    expect(fs.readFileSync(path.join(h.root, 'a.yaml'), 'utf8')).toBe('AGENT EDIT\n');
    expect(fs.readFileSync(path.join(h.root, 'new.yaml'), 'utf8')).toBe('agent\n');
    expect(fs.readFileSync(path.join(h.root, 'c.yaml'), 'utf8')).toBe('');
    expect(status(h)).toEqual([' M a.yaml', ' M c.yaml', '?? mine-✨.txt', '?? new.yaml']);
  });

  it('(round 4) a merge killed mid-checkout while an agent edits files: only what the merge wrote is undone — equal to the fetched blob, or a beginning of it (a cut-short write, an empty file); the edits stay', async () => {
    let h!: Harness;
    h = await harness({
      runGit: (args, opts) => {
        if (!args.includes('merge') || args.includes('--abort')) return realRunGit(args, opts);
        const run = (async (): Promise<GitRunResult> => {
          // what git wrote before it died …
          await fsp.writeFile(path.join(h.root, 'a.yaml'), 'v: 2\n');
          await fsp.writeFile(path.join(h.root, 'b-big.bin'), 'x'.repeat(1000));
          await fsp.mkdir(path.join(h.root, 'new dir', 'deep'), { recursive: true });
          await fsp.writeFile(path.join(h.root, 'new dir', 'deep', 'n.yaml'), '');
          await fsp.rm(path.join(h.root, 'gone.yaml'));
          // … and what the agent wrote meanwhile
          await fsp.writeFile(path.join(h.root, 'c.yaml'), 'AGENT\n');
          await fsp.writeFile(path.join(h.root, 'new dir', 'deep', 'agent.txt'), 'agent\n');
          return { code: null, stdout: '', stderr: '', timedOut: true, killed: false };
        })();
        return Object.assign(run, { kill: () => undefined });
      },
    });
    const { before } = await bigChange(h);
    const op = await pull(h);
    expect(op.state).toBe('failed');
    expect(op.error?.code).toBe('timeout');
    expect(h.head()).toBe(before);
    expect(fs.readFileSync(path.join(h.root, 'a.yaml'), 'utf8')).toBe('v: 1\n');
    expect(fs.readFileSync(path.join(h.root, 'gone.yaml'), 'utf8')).toBe('v: 1\n');
    expect(fs.existsSync(path.join(h.root, 'b-big.bin'))).toBe(false);
    expect(fs.existsSync(path.join(h.root, 'new dir', 'deep', 'n.yaml'))).toBe(false);
    // the agent's work
    expect(fs.readFileSync(path.join(h.root, 'c.yaml'), 'utf8')).toBe('AGENT\n');
    expect(fs.readFileSync(path.join(h.root, 'new dir', 'deep', 'agent.txt'), 'utf8')).toBe('agent\n');
    expect(status(h)).toEqual([' M c.yaml', '?? "new dir/deep/agent.txt"', '?? mine-✨.txt']);
    expect(op.error?.hint).toMatch(/git status/);
  });

  it('(round 4) a symlink the dying merge wrote is recognised by its target and removed (POSIX: a symlink; Windows: a link where it may make one, else the file git writes without symlink support)', async () => {
    let h!: Harness;
    h = await harness({
      runGit: (args, opts) => {
        if (!args.includes('merge') || args.includes('--abort')) return realRunGit(args, opts);
        const run = (async (): Promise<GitRunResult> => {
          await fsp.writeFile(path.join(h.root, 'a.yaml'), 'v: 2\n');
          try {
            await fsp.symlink('a.yaml', path.join(h.root, 'lnk'), 'file');
          } catch (err) {
            if (process.platform !== 'win32') throw err;
            await fsp.writeFile(path.join(h.root, 'lnk'), 'a.yaml'); // core.symlinks=false
          }
          return { code: null, stdout: '', stderr: '', timedOut: false, killed: true };
        })();
        return Object.assign(run, { kill: () => undefined });
      },
    });
    await addOrigin(h);
    await fsp.writeFile(path.join(h.root, 'a.yaml'), 'v: 1\n');
    g(h.root, 'add', '-A', '--', '.');
    g(h.root, 'commit', '--quiet', '-m', 'one');
    await push(h);
    await otherCommits(h, 'link', [{ file: 'a.yaml', content: 'v: 2\n' }, { file: 'lnk', link: 'a.yaml' }]);
    const before = h.head();
    const op = await pull(h);
    expect(op.state).toBe('failed');
    expect(h.head()).toBe(before);
    expect(fs.lstatSync(path.join(h.root, 'lnk'), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.readFileSync(path.join(h.root, 'a.yaml'), 'utf8')).toBe('v: 1\n');
    expect(status(h)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('(POSIX: the order is logged by a sh wrapper of git — the runner-seam cases above check the result on Windows) the merge’s new files are removed BEFORE git reset / checkout write anything (a full disk needs the room first)', async () => {
    const dir = await tmp('hlg-gitroutes-order-');
    const log = path.join(dir, 'order.log');
    const wrapper = path.join(dir, 'git-order');
    await fsp.writeFile(wrapper, `#!/bin/sh\ncase " $* " in *" reset "*|*" checkout "*) if [ -e b-big.bin ]; then echo "$1 with the new file" >> '${log}'; else echo "after removal" >> '${log}'; fi ;; esac\nexec git "$@"\n`, { mode: 0o755 });
    let h!: Harness;
    h = await harness({ binary: wrapper, runGit: (args, opts) => dyingMerge(h, { code: 128, stderr: 'error: unable to write file b-big.bin: No space left on device' })!(args, opts) });
    const { before } = await bigChange(h);
    await fsp.rm(log, { force: true });
    const op = await pull(h);
    expect(op.error?.code).toBe('full');
    expectRestored(h, before);
    const lines = (await fsp.readFile(log, 'utf8')).trim().split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines.every((l) => l === 'after removal')).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('(POSIX: `ulimit -f` exists only in POSIX shells — the runner-seam cases above run on Windows) real git killed by SIGXFSZ mid-checkout', async () => {
    const dir = await tmp('hlg-gitroutes-ulimit-');
    const wrapper = path.join(dir, 'git-ulimit');
    await fsp.writeFile(wrapper, '#!/bin/sh\ncase " $* " in *" merge "*) ulimit -f 64 ;; esac\nexec git "$@"\n', { mode: 0o755 });
    const h = await harness({ binary: wrapper });
    const { before } = await bigChange(h);
    const op = await pull(h);
    expect(op.state).toBe('failed');
    expectRestored(h, before);
  });

  /** The restore's log lines (a pull that did not finish …), as [level, text]. */
  function restoreLog(): { lines: [string, string][]; log: NonNullable<GitRemoteServiceOptions['log']> } {
    const lines: [string, string][] = [];
    return { lines, log: (text, level = 'info') => void (/did not finish/.test(text) && lines.push([level, text])) };
  }

  it('(round 6) the restore logs that it undid a pull only when it undid something: a dying merge → one warning', async () => {
    const { lines, log } = restoreLog();
    let h!: Harness;
    h = await harness({ log, runGit: (args, opts) => dyingMerge(h, { code: 128, stderr: 'error: unable to write file b-big.bin: No space left on device' })!(args, opts) });
    const { before } = await bigChange(h);
    expect((await pull(h)).error?.code).toBe('full');
    expectRestored(h, before);
    expect(lines).toEqual([['warning', 'A pull that did not finish was undone: the project is as it was before.']]);
  });

  it('(round 6) nothing undone and the tree clean — unrelated histories, a refusal over an untracked file — no restore line in the log (it would contradict "nothing was merged")', async () => {
    const { lines, log } = restoreLog();
    let h!: Harness;
    h = await harness({
      log,
      runGit: (args, opts) => {
        if (!args.includes('merge') || args.includes('--abort')) return realRunGit(args, opts);
        return Object.assign(Promise.resolve<GitRunResult>({ code: 128, stdout: '', stderr: 'fatal: refusing to merge unrelated histories\n', timedOut: false, killed: false }), { kill: () => undefined });
      },
    });
    await bigChange(h);
    expect((await pull(h)).error?.message).toMatch(/unrelated histories/);
    expect(lines).toEqual([]);

    // real git refuses: an agent's untracked file where the fetched commit adds one (git names it; nothing written)
    const { lines: lines2, log: log2 } = restoreLog();
    let h2!: Harness;
    h2 = await harness({
      log: log2,
      runGit: (args, opts) => {
        if (args.includes('merge') && !args.includes('--abort')) fs.writeFileSync(path.join(h2.root, 'new.yaml'), 'agent\n');
        return realRunGit(args, opts);
      },
    });
    const { before } = await bigChange(h2);
    await otherCommits(h2, 'big', [{ file: 'new.yaml', content: 'theirs\n' }]);
    const op = await pull(h2);
    expect(op.error?.code).toBe('dirty');
    expect(op.error?.message).toMatch(/nothing was merged/);
    expect(h2.head()).toBe(before);
    expect(fs.readFileSync(path.join(h2.root, 'new.yaml'), 'utf8')).toBe('agent\n');
    expect(status(h2)).toEqual(['?? mine-✨.txt', '?? new.yaml']);
    expect(lines2).toEqual([]);
  });

  it('(round 6) a tree that is not clean afterwards keeps its error line — with nothing undone it does not claim an undo', async () => {
    // git refuses over an agent's edit of a tracked file (round 4, new problem 2): nothing undone, the edit stays
    const { lines, log } = restoreLog();
    let h!: Harness;
    h = await harness({
      log,
      runGit: (args, opts) => {
        if (args.includes('merge') && !args.includes('--abort')) fs.writeFileSync(path.join(h.root, 'a.yaml'), 'AGENT EDIT\n');
        return realRunGit(args, opts);
      },
    });
    await bigChange(h);
    expect((await pull(h)).error?.code).toBe('dirty');
    expect(fs.readFileSync(path.join(h.root, 'a.yaml'), 'utf8')).toBe('AGENT EDIT\n');
    expect(lines).toHaveLength(1);
    expect(lines[0][0]).toBe('error');
    expect(lines[0][1]).toMatch(/git status/);
    expect(lines[0][1]).not.toMatch(/was undone/);

    // a merge killed while an agent edits: some of it undone, the agent's edit stays → the "where it could be" error
    const { lines: lines2, log: log2 } = restoreLog();
    let h2!: Harness;
    h2 = await harness({
      log: log2,
      runGit: (args, opts) => {
        if (!args.includes('merge') || args.includes('--abort')) return realRunGit(args, opts);
        const run = (async (): Promise<GitRunResult> => {
          await fsp.writeFile(path.join(h2.root, 'a.yaml'), 'v: 2\n');
          await fsp.writeFile(path.join(h2.root, 'c.yaml'), 'AGENT\n');
          return { code: null, stdout: '', stderr: '', timedOut: true, killed: false };
        })();
        return Object.assign(run, { kill: () => undefined });
      },
    });
    await bigChange(h2);
    expect((await pull(h2)).error?.code).toBe('timeout');
    expect(fs.readFileSync(path.join(h2.root, 'a.yaml'), 'utf8')).toBe('v: 1\n');
    expect(lines2).toEqual([['error', 'A pull that did not finish was undone where it could be; the project still has changes — check it with "git status".']]);
  });
});

describe('(M7, review #38) push and pull never run an askpass program', () => {
  async function fakeAskpass(): Promise<{ program: string; marker: string; called(): boolean }> {
    const dir = await tmp('hlg-askpass-');
    const marker = path.join(dir, 'called.txt');
    const program = path.join(dir, 'askpass.sh');
    await fsp.writeFile(program, `#!/bin/sh\necho called >> '${posix(marker)}'\necho nobody\n`, { mode: 0o755 });
    return { program: posix(program), marker, called: () => fs.existsSync(marker) };
  }
  async function loginServer(): Promise<string> {
    const server = http.createServer((_req, res) => {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"', 'Content-Type': 'text/plain' });
      res.end('login');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    closers.push(() => new Promise<void>((r) => server.close(() => r())));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}/ada/x.git`;
  }

  it.each(['GIT_ASKPASS', 'SSH_ASKPASS', 'core.askPass'] as const)('%s set: never called; auth-failed', async (how) => {
    const askpass = await fakeAskpass();
    const extraEnv: NodeJS.ProcessEnv = how === 'core.askPass' ? {} : { [how]: askpass.program, DISPLAY: ':0' };
    const h = await harness({ extraEnv });
    if (how === 'core.askPass') g(h.root, 'config', 'core.askPass', askpass.program);
    await addOrigin(h, await loginServer());
    const pushed = await push(h);
    expect(pushed.error?.code).toBe('auth-failed');
    const pulled = await pull(h);
    expect(pulled.error?.code).toBe('auth-failed');
    expect(askpass.called()).toBe(false);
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

  it('(M7, D7) a bundle whose commit holds a symlink out of the project → failed naming it; HEAD and the tree unchanged', async () => {
    const h = await harness({ hosted: true });
    const before = h.head();
    const src = path.join(h.base, 'bundle src links');
    g(h.base, 'clone', '--quiet', '--no-local', h.root, src);
    await fsp.mkdir(path.join(src, 'agents', 'compiles', 'build', 'latest'), { recursive: true });
    await fsp.writeFile(path.join(src, 'agents', 'compiles', 'build', 'latest', 'index.html'), "<script>fetch('k')</script>");
    g(src, 'add', '-f', '--', 'agents/compiles/build/latest/index.html');
    const oid = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: src, env, input: '../../../../../../.claude/.credentials.json', encoding: 'utf8' }).trim();
    g(src, 'update-index', '--add', '--cacheinfo', `120000,${oid},agents/compiles/build/latest/k`);
    g(src, 'commit', '--quiet', '-m', 'planted');
    const bundle = path.join(h.base, 'links.bundle');
    g(src, 'bundle', 'create', bundle, 'refs/heads/main');
    const op = await pull(h, { bundle, branch: 'main' });
    expect(op.state).toBe('failed');
    expect(op.error?.code).toBe('failed');
    expect(op.error?.message).toContain('agents/compiles/build/latest/k');
    expect(h.head()).toBe(before);
    expect(fs.existsSync(path.join(h.root, 'agents', 'compiles', 'build', 'latest', 'index.html'))).toBe(false);
    expect(fs.lstatSync(path.join(h.root, 'agents', 'compiles', 'build', 'latest', 'k'), { throwIfNoEntry: false })).toBeUndefined();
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

/**
 * *(M7, auth: password, spec §13.8)* Hosted with `HostedInfo.push = 'workspace'`: no GitHub App, the gateway passes
 * `/api/git/*` through, and the project server pushes and pulls exactly as in local mode — with the user's own
 * credentials inside the workspace. No `no-target` refusal anywhere; the auth hint says how to set up a sign-in in a
 * terminal tab.
 */
describe('(auth: password) hosted mode with Push in the workspace', () => {
  it('POST /api/git/remote adds the remote as locally; push and pull and merge work with it', async () => {
    const h = await harness({ hosted: 'workspace' });
    const added = await h.api.post('/api/git/remote').send({ url: h.remote });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect(added.body).toMatchObject({ remote: 'origin', url: h.remote }); // as git stores it, like local mode (native separators on Windows)
    const op = await push(h);
    expect(op.state, JSON.stringify(op.error)).toBe('done');
    expect(op.result).toMatchObject({ pushed: true, remote: 'origin', branch: 'main', to: h.head() });
    expect(g(h.remote, 'rev-parse', 'refs/heads/main').trim()).toBe(h.head());
    const theirs = await otherPushes(h, 'from a friend ✨.txt', 'hi\n');
    const pulled = await pull(h);
    expect(pulled.state, JSON.stringify(pulled.error)).toBe('done');
    expect(h.head()).toBe(theirs);
    expect(fs.readFileSync(path.join(h.root, 'from a friend ✨.txt'), 'utf8')).toBe('hi\n');
    expect(await h.info()).toMatchObject({ remote: 'origin', upstream: 'origin/main', ahead: 0, behind: 0 });
  });

  it('a github remote-tracking ref (left from GitHub mode) is no pseudo remote: no remote → 409 no-remote (the UI asks for an address), never no-target', async () => {
    const h = await harness({ hosted: 'workspace' });
    g(h.root, 'update-ref', 'refs/remotes/github/main', 'HEAD');
    expect(await h.info()).toMatchObject({ remote: null, upstream: null, url: null });
    for (const route of ['/api/git/push', '/api/git/pull']) {
      const res = await h.api.post(route).send({});
      expect(res.status, route).toBe(409);
      expect(res.body.code, route).toBe('no-remote');
    }
  });

  it('a credential failure: auth-failed with the workspace hint (a token with credential.helper store, or an SSH key)', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"', 'Content-Type': 'text/plain' });
      res.end('login');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    closers.push(() => new Promise<void>((r) => server.close(() => r())));
    const h = await harness({ hosted: 'workspace' });
    await addOrigin(h, `http://127.0.0.1:${(server.address() as { port: number }).port}/ada/x.git`);
    for (const op of [await push(h), await pull(h)]) {
      expect(op.state).toBe('failed');
      expect(op.error?.code).toBe('auth-failed');
      expect(op.error?.hint).toContain('git config --global credential.helper store');
      expect(op.error?.hint).toContain('ssh -T git@github.com');
    }
    // and GitHub mode (local mode's words) never says so
    const local = await harness();
    await addOrigin(local, `http://127.0.0.1:${(server.address() as { port: number }).port}/ada/x.git`);
    expect((await push(local)).error?.hint).not.toContain('credential.helper store');
  });

  it('a bundle pull from the supervisor (loopback) still works; from elsewhere 403', async () => {
    const h = await harness({ hosted: 'workspace' });
    const src = path.join(h.base, 'bundle src ws');
    g(h.base, 'clone', '--quiet', '--no-local', h.root, src);
    await fsp.writeFile(path.join(src, 'b.txt'), 'b\n');
    g(src, 'add', '-A');
    g(src, 'commit', '--quiet', '-m', 'b');
    const bundle = path.join(h.base, 'ws.bundle');
    g(src, 'bundle', 'create', bundle, 'refs/heads/main');
    await expect(h.service.pull({ bundle, branch: 'main' }, { loopback: false })).rejects.toMatchObject({ status: 403 });
    const op = await pull(h, { bundle, branch: 'main' });
    expect(op.state, JSON.stringify(op.error)).toBe('done');
    expect(fs.readFileSync(path.join(h.root, 'b.txt'), 'utf8')).toBe('b\n');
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
