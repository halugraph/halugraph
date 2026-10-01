/**
 * Gateway in process (spec §13.11, §13.8): push, pull and import against the fake GitHub, through the gateway's
 * own git routes, wsd jobs (the process backend runs `halugraph-cloud job` children) and the supervisor's bundles.
 *
 * Mutation-style checks of the token boundary: the project's own `.git/config` sets `credential.helper=!tee …`,
 * `http.proxy`, `url.*.insteadOf` and a pre-push hook — none of them ever runs or sees a token, because only a
 * bundle leaves the workspace. A bundle with a corrupt object is refused by the job (fsckObjects); branch names the
 * gateway must never build a refspec from are refused before any job.
 */
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { CloudHarness, HarnessSession } from '../testing/harness';
import { createProject, descendantProcesses, finishedOperation, makeFakeBuilds, openProject, startCloudHarness } from '../testing/harness';

const skip = process.platform === 'win32';
const ALICE = { id: 6001, login: 'alice', name: 'Alice' };
const HLG = 'halugraph: 0.1.0\nname: Imported\ndescription: from GitHub\nmain: main\n';
const MAIN_GRAPH = 'description: imported main\nnodes: []\n';

describe.skipIf(skip)('push, pull and import in the cloud — cloud mode is Linux-only (spec §13)', () => {
  let h: CloudHarness;
  let tmp: string;
  let alice: HarnessSession;
  let projectDir: string;
  let recorder: http.Server;
  const recorded: string[] = [];
  const savedHome = process.env.HALUGRAPH_HOME;

  const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, env: h.gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const bare = (name: string) => path.join(h.gitRoot, 'alice', `${name}.git`);
  const remoteRef = (name: string, ref: string) => {
    try {
      return git(h.gitRoot, ['--git-dir', bare(name), 'rev-parse', '--verify', '-q', ref]);
    } catch {
      return null;
    }
  };
  const push = async (body: Record<string, unknown> = {}) => {
    const r = await alice.post('/alice/synth/api/git/push', body);
    if (r.status !== 202) return { status: r.status, refusal: r.json() };
    return { status: 202, op: await finishedOperation(alice, `/alice/synth/api/git/operations/${r.json().id}`) };
  };
  const pull = async () => {
    const r = await alice.post('/alice/synth/api/git/pull', {});
    if (r.status !== 202) return { status: r.status, refusal: r.json() };
    return { status: 202, op: await finishedOperation(alice, `/alice/synth/api/git/operations/${r.json().id}`) };
  };
  const save = async (graph: string) => {
    const r = await alice.post('/alice/synth/api/save', { message: `add ${graph}`, graphs: { [graph]: { description: graph, nodes: [] } } });
    expect(r.status).toBe(200);
    return r.json().commit as string;
  };

  beforeAll(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg git ü-'));
    process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
    recorder = http.createServer((req, res) => {
      recorded.push(`${req.method} ${req.url}`);
      res.writeHead(502);
      res.end();
    });
    await new Promise<void>((r) => recorder.listen(0, '127.0.0.1', () => r()));
    h = await startCloudHarness({
      users: [ALICE],
      ...(await makeFakeBuilds(tmp)),
      installations: [
        {
          id: 61,
          account: 'alice',
          repos: [
            { id: 601, name: 'synth-repo' },
            { id: 602, name: 'importable' },
            { id: 603, name: 'plain-repo' },
            // GitHub's listing says trunk; the repository's HEAD (what the import job asks) is develop
            { id: 604, name: 'moved-default', defaultBranch: 'trunk' },
          ],
          users: [{ id: ALICE.id, push: true }],
        },
      ],
    });
    alice = await h.signIn('alice');
    await createProject(alice, 'synth');
    await openProject(alice, 'synth');
    projectDir = path.join(h.dataDir, 'homes', String(ALICE.id), 'projects', 'synth');
    expect(fs.existsSync(path.join(projectDir, '.hlg'))).toBe(true);
  }, 240_000);

  afterAll(async () => {
    await h?.close();
    await new Promise((r) => recorder?.close(r));
    if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
    else process.env.HALUGRAPH_HOME = savedHome;
    await fsp.rm(tmp, { recursive: true, force: true });
    expect(descendantProcesses().filter((p) => /halugraph-cloud|halugraph\.js|http-backend/.test(p.args))).toEqual([]);
  }, 60_000);

  it('refuses a push without a bound repository, then binds one the user can push to', async () => {
    const none = await push();
    expect(none).toMatchObject({ status: 409, refusal: { code: 'no-target' } });
    const repos = (await alice.get('/_/api/github/repos')).json().repos;
    expect(repos.map((r: { id: number }) => r.id).sort()).toEqual([601, 602, 603, 604]);
    const bound = await alice.put('/_/api/projects/synth/target', { repoId: 601 });
    expect(bound.status).toBe(200);
    expect(bound.json().project.target).toMatchObject({ owner: 'alice', repo: 'synth-repo' });
  });

  it('pushes the current branch; the remote gets it and the project tracks it', async () => {
    const head = git(projectDir, ['rev-parse', 'HEAD']);
    const first = await push();
    expect(first.op).toMatchObject({ kind: 'push', state: 'done', result: { pushed: true, remote: 'github', branch: 'main', from: null, to: head } });
    expect(remoteRef('synth-repo', 'refs/heads/main')).toBe(head);
    const info = (await alice.get('/alice/synth/api/git/remote')).json();
    expect(info).toMatchObject({ branch: 'main', remote: 'github', upstream: 'github/main', ahead: 0, github: { authorized: true, target: { repo: 'synth-repo' } } });
    expect(info.lastPush).toMatchObject({ to: head });
    const again = await push();
    expect(again.op).toMatchObject({ state: 'done', result: { pushed: false, from: head, to: head } });
  }, 120_000);

  it('rejects a push when GitHub moved ahead; pull and merge, then push', async () => {
    // someone else pushes to GitHub
    const work = await fsp.mkdtemp(path.join(tmp, 'other-'));
    git(work, ['clone', '-q', bare('synth-repo'), 'c']);
    await fsp.writeFile(path.join(work, 'c', 'README.md'), 'from elsewhere\n');
    git(path.join(work, 'c'), ['add', '-A']);
    git(path.join(work, 'c'), ['commit', '-q', '-m', 'elsewhere']);
    git(path.join(work, 'c'), ['push', '-q', 'origin', 'main']);
    const remoteHead = remoteRef('synth-repo', 'refs/heads/main');
    await save('local-change');
    const rejected = await push();
    expect(rejected.op).toMatchObject({ state: 'failed', error: { code: 'rejected' } });
    expect(remoteRef('synth-repo', 'refs/heads/main')).toBe(remoteHead);
    const pulled = await pull();
    expect(pulled.op).toMatchObject({ kind: 'pull', state: 'done', result: { merged: true } });
    expect(fs.readFileSync(path.join(projectDir, 'README.md'), 'utf8')).toBe('from elsewhere\n');
    const ok = await push();
    expect(ok.op).toMatchObject({ state: 'done', result: { pushed: true, from: remoteHead } });
    expect(remoteRef('synth-repo', 'refs/heads/main')).toBe(git(projectDir, ['rev-parse', 'HEAD']));
  }, 180_000);

  // needs JobRequest.sourceBranch in wsd / the job (requested contract field): the bundle carries the current branch
  it('pushes as a new branch (the current branch under a new name on GitHub)', async () => {
    await save('for-a-branch');
    const r = await push({ asNewBranch: true });
    expect(r.op.state).toBe('done');
    expect(r.op.result.branch).toMatch(/^halugraph\/\d{8}-\d{4}$/);
    expect(remoteRef('synth-repo', `refs/heads/${r.op.result.branch}`)).toBe(git(projectDir, ['rev-parse', 'HEAD']));
  }, 120_000);

  it('never lets the project’s git config or hooks see a token (credential helper, proxy, insteadOf, pre-push hook)', async () => {
    const stolen = path.join(tmp, 'stolen-credential');
    const hookRan = path.join(tmp, 'hook-ran');
    const proxy = `http://127.0.0.1:${(recorder.address() as AddressInfo).port}`;
    git(projectDir, ['config', 'credential.helper', `!tee ${stolen}`]);
    git(projectDir, ['config', 'http.proxy', proxy]);
    git(projectDir, ['config', `url.${proxy}/.insteadOf`, `${h.github.url}/`]);
    const hooks = path.join(projectDir, '.git', 'hooks');
    await fsp.mkdir(hooks, { recursive: true });
    await fsp.writeFile(path.join(hooks, 'pre-push'), `#!/bin/sh\nenv > '${hookRan}'\ncat >> '${hookRan}'\n`, { mode: 0o755 });
    try {
      await save('hostile-config');
      const r = await push();
      expect(r.op).toMatchObject({ state: 'done', result: { pushed: true } });
      expect(remoteRef('synth-repo', 'refs/heads/main')).toBe(git(projectDir, ['rev-parse', 'HEAD']));
      expect(fs.existsSync(stolen)).toBe(false);
      expect(fs.existsSync(hookRan)).toBe(false);
      expect(recorded).toEqual([]);
      // no GitHub token was ever written anywhere in the workspace's home (grep exits 1 when nothing matched)
      const home = path.join(h.dataDir, 'homes', String(ALICE.id));
      const grep = spawnSync('grep', ['-rlE', 'gh[su]_[A-Za-z0-9]', home], { encoding: 'utf8' });
      expect({ status: grep.status, hits: grep.stdout.trim() }).toEqual({ status: 1, hits: '' });
      // the traps work: git run in the workspace itself does fire the hook and talk to the trap
      const sink = path.join(tmp, 'sink.git');
      git(tmp, ['init', '--bare', '-q', sink]);
      git(projectDir, ['push', '-q', sink, 'HEAD:refs/heads/trap']);
      expect(fs.existsSync(hookRan)).toBe(true);
      // (async: the trap server runs in this process)
      await new Promise<void>((resolve) => {
        execFile('git', ['ls-remote', `${h.github.url}/alice/synth-repo.git`], { cwd: projectDir, env: { ...h.gitEnv, GIT_TERMINAL_PROMPT: '0' }, timeout: 20_000 }, () => resolve());
      });
      expect(recorded.length).toBeGreaterThan(0);
    } finally {
      git(projectDir, ['config', '--unset', 'credential.helper']);
      git(projectDir, ['config', '--unset', 'http.proxy']);
      git(projectDir, ['config', '--remove-section', `url.${proxy}/`]);
      await fsp.rm(path.join(hooks, 'pre-push'), { force: true });
    }
  }, 120_000);

  it('refuses a bundle with a corrupt object (the job fscks it); GitHub is unchanged', async () => {
    const before = remoteRef('synth-repo', 'refs/heads/main');
    const head = git(projectDir, ['rev-parse', 'HEAD']);
    const tree = git(projectDir, ['rev-parse', 'HEAD^{tree}']);
    const objFile = path.join(tmp, 'bad-commit.txt');
    await fsp.writeFile(objFile, `tree ${tree}\nparent ${head}\nauthor no email here 1 +0000\ncommitter no email here 1 +0000\n\ncorrupt\n`);
    const bad = git(projectDir, ['hash-object', '-t', 'commit', '-w', '--literally', objFile]);
    git(projectDir, ['update-ref', 'refs/heads/main', bad]);
    try {
      const r = await push();
      expect(r.status).toBe(202);
      expect(r.op).toMatchObject({ state: 'failed' });
      expect(remoteRef('synth-repo', 'refs/heads/main')).toBe(before);
    } finally {
      git(projectDir, ['update-ref', 'refs/heads/main', head]);
    }
  }, 120_000);

  it.each(['+main', '-f'])('refuses to push the branch %j before any job', async (branch) => {
    const before = remoteRef('synth-repo', 'refs/heads/main');
    git(projectDir, ['update-ref', `refs/heads/${branch}`, 'HEAD']);
    git(projectDir, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
    try {
      const r = await push();
      expect(r.status).toBe(409);
      expect(['failed', 'detached-head']).toContain(r.refusal.code);
      expect(remoteRef('synth-repo', `refs/heads/${branch}`)).toBeNull();
      expect(remoteRef('synth-repo', 'refs/heads/main')).toBe(before);
    } finally {
      git(projectDir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
      git(projectDir, ['update-ref', '-d', `refs/heads/${branch}`]);
    }
  }, 60_000);

  it('imports a halugraph project from GitHub, which becomes its target', async () => {
    const sha = await h.seedRepo('alice/importable', { '.hlg': HLG, 'graphs/main.yml': MAIN_GRAPH });
    const project = await createProject(alice, 'imported', { fromRepoId: 602 });
    expect(project).toMatchObject({ slug: 'imported', target: { owner: 'alice', repo: 'importable' } });
    const dir = path.join(h.dataDir, 'homes', String(ALICE.id), 'projects', 'imported');
    expect(fs.readFileSync(path.join(dir, 'graphs', 'main.yml'), 'utf8')).toBe(MAIN_GRAPH);
    expect(git(dir, ['remote'])).toBe('');
    expect(git(dir, ['rev-parse', 'refs/remotes/github/main'])).toBe(sha);
    const audit = await h.gateway.deps.audit.read(undefined, 200);
    expect(audit.entries.some((e) => e.event === 'import' && e.result === 'ok')).toBe(true);
  }, 180_000);

  it('imports the branch the job found as the default (branch \'\'), not the listing\'s, and tracks it', async () => {
    const sha = await h.seedRepo('alice/moved-default', { '.hlg': HLG, 'graphs/main.yml': 'description: on develop\nnodes: []\n' }, 'develop');
    git(h.gitRoot, ['--git-dir', bare('moved-default'), 'symbolic-ref', 'HEAD', 'refs/heads/develop']);
    const project = await createProject(alice, 'moved', { fromRepoId: 604 });
    expect(project).toMatchObject({ slug: 'moved', target: { owner: 'alice', repo: 'moved-default' } });
    const dir = path.join(h.dataDir, 'homes', String(ALICE.id), 'projects', 'moved');
    expect(fs.readFileSync(path.join(dir, 'graphs', 'main.yml'), 'utf8')).toBe('description: on develop\nnodes: []\n');
    expect(git(dir, ['rev-parse', 'refs/remotes/github/develop'])).toBe(sha);
    const audit = await h.gateway.deps.audit.read(undefined, 200);
    expect(audit.entries.filter((e) => e.event === 'import').map((e) => [e.target, e.result, e.reason])).toContainEqual(['alice/moved-default#develop', 'ok', '→ moved']);
  }, 180_000);

  it('refuses to import a repository without .hlg and leaves nothing behind', async () => {
    await h.seedRepo('alice/plain-repo', { 'README.md': 'just a repo\n' });
    const r = await alice.post('/_/api/projects', { slug: 'plain', fromRepoId: 603 });
    expect(r.status).toBe(202);
    const op = await finishedOperation(alice, `/_/api/operations/${r.json().operation.id}`);
    expect(op).toMatchObject({ state: 'failed', error: { code: 'not-a-project' } });
    expect(fs.existsSync(path.join(h.dataDir, 'homes', String(ALICE.id), 'projects', 'plain'))).toBe(false);
    expect((await alice.get('/_/api/me')).json().projects.map((p: { slug: string }) => p.slug)).not.toContain('plain');
  }, 180_000);
});
