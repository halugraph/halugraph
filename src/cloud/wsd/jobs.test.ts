import fsp from 'node:fs/promises';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import type { JobRequest } from '../contracts';
import { cloudCommand } from '../entry';
import { runJob } from '../job/job';
import { makeGitWorld, type GitWorld } from '../job/testGit';
import { startFakeDocker, type AttachContext, type FakeDocker } from '../testing/fakeDocker';
import { createDockerClient, jobContainerSpec } from './docker';
import { createGithubApp } from './githubApp';
import { createJobRunner, dockerJobTransport, JobRequestError, jobRequestProblem, processJobTransport } from './jobs';
import { startMiniGithub, testAppKeys, type MiniGithub } from './testGithubApi';

const LINUX = process.platform !== 'win32';
const d = LINUX ? describe : describe.skip;
const KEYS = testAppKeys();
const USER_TOKEN = 'ghu_user1token';
const clock = (() => {
  let t = Date.UTC(2026, 9, 1, 12, 0, 0);
  return { now: () => (t += 7) };
})();

const PUSH: JobRequest = { user: 1001, seq: 7, kind: 'push', installationId: 77, repoId: 555, fullName: 'skmp/synth', branch: 'main', userToken: USER_TOKEN };

async function collect(r: Readable): Promise<Buffer> {
  const out: Buffer[] = [];
  for await (const c of r) out.push(c as Buffer);
  return Buffer.concat(out);
}

describe('job requests (spec §13.8)', () => {
  it('accepts a valid request and refuses every malformed field', () => {
    expect(jobRequestProblem(PUSH)).toBeNull();
    expect(jobRequestProblem({ ...PUSH, kind: 'import', branch: '' })).toBeNull();
    expect(jobRequestProblem({ ...PUSH, branch: 'halugraph/20261001-1230', sourceBranch: 'feature/ä' })).toBeNull();
    const bad: Partial<JobRequest>[] = [
      { branch: 'x:main' },
      { branch: '+main' },
      { branch: '-f' },
      { branch: '' },
      { kind: 'pull', branch: '' },
      { kind: 'clone' as JobRequest['kind'] },
      { user: 0 },
      { seq: -1 },
      { installationId: 1.5 },
      { repoId: NaN },
      { fullName: '../x' },
      { fullName: 'a/b.git' },
      { userToken: '' },
      { userToken: 'tok\r\nX: y' },
      // sourceBranch: push only, and a branch name halugraph can build a refspec from
      { sourceBranch: 'x:main' },
      { sourceBranch: '+main' },
      { sourceBranch: '-f' },
      { sourceBranch: '' },
      { sourceBranch: 5 as unknown as string },
      { sourceBranch: null as unknown as string },
      { kind: 'pull', sourceBranch: 'main' },
      { kind: 'import', branch: '', sourceBranch: 'main' },
    ];
    for (const b of bad) expect(jobRequestProblem({ ...PUSH, ...b }), JSON.stringify(b)).not.toBeNull();
  });
});

d('jobs through the docker transport (cloud mode is Linux-only (spec §13))', () => {
  let w: GitWorld;
  let gh: MiniGithub;
  let fake: FakeDocker;
  let program: ((ctx: AttachContext) => void) | null;
  const logs: string[] = [];

  /** The fake container's program: the real job runner, in this process. */
  const realJob = (ctx: AttachContext) => {
    void (async () => {
      const work = await fsp.mkdtemp(path.join(w.dir, 'ctr-work-'));
      const stdout = new PassThrough();
      stdout.on('data', (dd: Buffer) => ctx.stdout(dd));
      const code = await runJob(['--work-dir', work], { stdin: ctx.stdin, stdout, stderr: new PassThrough(), env: { PATH: process.env.PATH } });
      setImmediate(() => ctx.exit(code));
    })();
  };

  beforeEach(async () => {
    w = await makeGitWorld();
    w.bare('skmp/synth');
    gh = await startMiniGithub({
      appId: 42,
      publicKeyPem: KEYS.publicKeyPem,
      users: [{ token: USER_TOKEN, id: 1001, login: 'skmp' }, { token: 'ghu_other', id: 1002, login: 'other' }],
      installations: [{ id: 77, repos: [{ id: 555, fullName: 'skmp/synth', push: true }, { id: 556, fullName: 'skmp/readonly', push: false }] }],
      gitRoot: w.root,
    });
    fake = await startFakeDocker();
    program = realJob;
    fake.options.onAttach = (ctx) => program?.(ctx);
    logs.length = 0;
  });
  afterEach(async () => {
    await fake.close();
    await gh.close();
    await w.close();
  });

  const runner = (o: { maxConcurrent?: number; timeoutMs?: number } = {}) =>
    createJobRunner({
      gitUrl: gh.url,
      insecureHttp: true,
      githubApp: createGithubApp({ appId: 42, privateKeyPem: KEYS.privateKeyPem, apiUrl: gh.url, clock }),
      transport: dockerJobTransport(createDockerClient(fake.socketPath), { version: '0.7.0', runtime: 'runc', slice: 'halugraph-ws.slice', dns: ['1.1.1.1'], subnetPool: '10.213.0.0/16' }),
      maxConcurrent: o.maxConcurrent ?? 2,
      clock,
      log: (l) => logs.push(l),
      timeoutMs: o.timeoutMs,
    });

  it('push: verifies, mints a one-repository token, runs the container, revokes the token and removes the container', async () => {
    const src = w.source('synth');
    const head = w.git(src, ['rev-parse', 'HEAD']);
    const jr = runner();
    const { outcome } = await jr.run(PUSH, Readable.from([w.bundle(src, 'refs/heads/main')]));
    expect(outcome).toEqual({ ok: true, old: null, new: head });
    expect(w.git(path.join(w.root, 'skmp/synth.git'), ['rev-parse', 'main'])).toBe(head);
    expect(gh.minted).toEqual([{ token: expect.any(String), installationId: 77, repoIds: [555], permissions: { contents: 'write' } }]);
    expect(gh.revoked).toEqual([gh.minted[0].token]);
    // the container is exactly the spec, and nothing secret is in anything Docker was told
    const create = fake.find('POST', /^\/containers\/create$/);
    expect(create).toHaveLength(1);
    expect(create[0].query.name).toMatch(/^hlg-job-7-[0-9a-f]{8}$/);
    expect(create[0].body).toEqual(jobContainerSpec({ seq: 7, user: 1001, version: '0.7.0', runtime: 'runc', slice: 'halugraph-ws.slice', dns: ['1.1.1.1'] }));
    const everything = JSON.stringify(fake.requests);
    expect(everything).not.toContain(gh.minted[0].token);
    expect(everything).not.toContain(USER_TOKEN);
    expect(JSON.stringify(logs)).not.toContain(gh.minted[0].token);
    expect(fake.containers.size).toBe(0);
    expect([...fake.networks.values()].map((n) => n.Name)).toEqual(['hlg-jobs']);
    expect(jr.active()).toBe(0);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({ event: 'job-push', user: 1001, repo: 'skmp/synth', branch: 'main', old: null, new: head, result: 'ok' });
  });

  it('push as a new branch: sourceBranch reaches the job, which pushes the bundle\'s branch under the new name', async () => {
    const src = w.source('synth');
    const head = w.commit(src, 'n.txt', 'new');
    // a tap on the job's stdin: what wsd wrote to it, the real job reads the same bytes
    const input: Buffer[] = [];
    const firstLine = () => JSON.parse(Buffer.concat(input).toString().split('\n')[0]) as Record<string, unknown>;
    program = (ctx) => {
      const tap = new PassThrough();
      ctx.stdin.on('data', (dd: Buffer) => input.push(dd));
      ctx.stdin.pipe(tap);
      realJob({ ...ctx, stdin: tap });
    };
    const jr = runner();
    const { outcome } = await jr.run({ ...PUSH, branch: 'halugraph/20261001-1000', sourceBranch: 'main' }, Readable.from([w.bundle(src, 'refs/heads/main')]));
    expect(outcome).toEqual({ ok: true, old: null, new: head });
    const remote = path.join(w.root, 'skmp/synth.git');
    expect(w.git(remote, ['for-each-ref', '--format=%(refname) %(objectname)'])).toBe(`refs/heads/halugraph/20261001-1000 ${head}`);
    expect(firstLine()).toMatchObject({ branch: 'halugraph/20261001-1000', sourceBranch: 'main', kind: 'push' });
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({ event: 'job-push', branch: 'halugraph/20261001-1000', result: 'ok' });
    // without sourceBranch the job line has none
    input.length = 0;
    w.commit(src, 'm.txt', 'more');
    await jr.run(PUSH, Readable.from([w.bundle(src, 'refs/heads/main')]));
    expect(firstLine()).toMatchObject({ branch: 'main', kind: 'push' });
    expect(firstLine()).not.toHaveProperty('sourceBranch');
  });

  it('import with branch "": the outcome names the default branch the job found', async () => {
    const remote = path.join(w.root, 'skmp/synth.git');
    const src = w.source('synth', 'trunk');
    const head = w.git(src, ['rev-parse', 'HEAD']);
    w.git(src, ['push', '--quiet', remote, 'trunk']);
    w.git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/trunk']);
    const jr = runner();
    const imported = await jr.run({ ...PUSH, kind: 'import', branch: '' }, null);
    expect(imported.outcome).toEqual({ ok: true, new: head, branch: 'trunk' });
    expect((await collect(imported.bundle!)).subarray(0, 16).toString()).toMatch(/^# v[23] git bundle/);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({ event: 'job-import', branch: 'trunk', result: 'ok' });
  });

  it('a successful import that names no branch, or a pull that names another, is a failure and its bundle is dropped', async () => {
    const sha = 'e'.repeat(40);
    let answer: Record<string, unknown> = {};
    program = (ctx) => {
      ctx.stdin.resume();
      ctx.stdout(JSON.stringify({ ...answer, bundleBytes: 4 }) + '\nBNDL');
      setImmediate(() => ctx.exit(0));
    };
    const jr = runner();
    answer = { ok: true, new: sha };
    const imp = await jr.run({ ...PUSH, kind: 'import', branch: '' }, null);
    expect(imp).toEqual({ outcome: { ok: false, code: 'failed', error: expect.stringMatching(/branch/) } });
    answer = { ok: true, new: sha, branch: 'other' };
    const pulled = await jr.run({ ...PUSH, kind: 'pull' }, null);
    expect(pulled).toEqual({ outcome: { ok: false, code: 'failed', error: expect.stringMatching(/branch/) } });
    await new Promise((r) => setTimeout(r, 50));
    expect(jr.active()).toBe(0);
    expect(fake.containers.size).toBe(0);
  });

  it('pull and import hand the bundle on; the job ends once it was read', async () => {
    const src = w.source('synth');
    const head = w.commit(src, 'x.txt', 'x');
    w.git(src, ['push', '--quiet', path.join(w.root, 'skmp/synth.git'), 'main']);
    const jr = runner();
    const pulled = await jr.run({ ...PUSH, kind: 'pull' }, null);
    expect(pulled.outcome).toEqual({ ok: true, new: head, branch: 'main' });
    expect(jr.active()).toBe(1);
    const bytes = await collect(pulled.bundle!);
    expect(bytes.subarray(0, 16).toString()).toMatch(/^# v[23] git bundle/);
    await new Promise((r) => setTimeout(r, 50));
    expect(jr.active()).toBe(0);
    const imported = await jr.run({ ...PUSH, kind: 'import', branch: '' }, null);
    expect(imported.outcome).toMatchObject({ ok: true, branch: 'main', new: head });
    await collect(imported.bundle!);
    expect(gh.revoked).toHaveLength(2);
    // a pull or an import only reads: its installation token cannot push
    expect(gh.minted.map((m) => m.permissions)).toEqual([{ contents: 'read' }, { contents: 'read' }]);
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.containers.size).toBe(0);
  });

  it('a user token of someone else, an expired one, or a repository without push → refused before any token or container', async () => {
    const jr = runner();
    const src = w.source('synth');
    const b = () => Readable.from([w.bundle(src, 'refs/heads/main')]);
    expect((await jr.run({ ...PUSH, userToken: 'ghu_other' }, b())).outcome).toMatchObject({ ok: false, code: 'auth-failed' });
    expect((await jr.run({ ...PUSH, userToken: 'ghu_expired' }, b())).outcome).toMatchObject({ ok: false, code: 'auth-required' });
    expect((await jr.run({ ...PUSH, repoId: 556, fullName: 'skmp/readonly' }, b())).outcome).toMatchObject({ ok: false, code: 'repo-missing' });
    expect((await jr.run({ ...PUSH, installationId: 78 }, b())).outcome).toMatchObject({ ok: false, code: 'repo-missing' });
    expect((await jr.run({ ...PUSH, repoId: 999 }, b())).outcome).toMatchObject({ ok: false, code: 'repo-missing' });
    expect(gh.minted).toEqual([]);
    expect(fake.find('POST', /^\/containers\/create$/)).toEqual([]);
    expect(jr.active()).toBe(0);
  });

  it('an installation token GitHub refuses → repo-missing, nothing runs', async () => {
    const jr = runner();
    gh.failNext(/access_tokens$/, 404);
    expect((await jr.run(PUSH, Readable.from([Buffer.from('x')]))).outcome).toMatchObject({ ok: false, code: 'repo-missing' });
    expect(fake.find('POST', /^\/containers\/create$/)).toEqual([]);
  });

  it('malformed requests throw before anything happens', async () => {
    const jr = runner();
    for (const r of [{ ...PUSH, branch: 'x:main' }, { ...PUSH, branch: '-f' }, { ...PUSH, userToken: '' }]) await expect(jr.run(r, Readable.from([]))).rejects.toBeInstanceOf(JobRequestError);
    await expect(jr.run(PUSH, null)).rejects.toThrow(/bundle/);
    expect(gh.requests).toEqual([]);
  });

  it('one job per user, max_concurrent_jobs overall; a job past its time is killed, removed and its token revoked', async () => {
    const started: AttachContext[] = [];
    program = (ctx) => {
      started.push(ctx); // never answers
      ctx.stdin.resume();
    };
    const jr = runner({ maxConcurrent: 1, timeoutMs: 400 });
    const first = jr.run(PUSH, Readable.from([Buffer.from('bundle')]));
    await new Promise((r) => setTimeout(r, 200));
    expect(started).toHaveLength(1);
    expect((await jr.run(PUSH, Readable.from([Buffer.from('x')]))).outcome).toMatchObject({ ok: false, code: 'busy', error: expect.stringMatching(/yours/) });
    expect((await jr.run({ ...PUSH, user: 1002, userToken: 'ghu_other' }, Readable.from([Buffer.from('x')]))).outcome).toMatchObject({ ok: false, code: 'busy' });
    expect((await first).outcome).toMatchObject({ ok: false, code: 'timeout' });
    expect(gh.revoked).toEqual([gh.minted[0].token]);
    expect(fake.containers.size).toBe(0);
    expect(jr.active()).toBe(0);
  });

  it('a docker wait that fails while the job runs is no unhandled rejection (it would end wsd)', async () => {
    const seen: unknown[] = [];
    const onUnhandled = (e: unknown) => seen.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      program = (ctx) => ctx.stdin.resume(); // still running
      fake.failNext('POST', /\/wait$/, 500, { message: 'dockerd restarting' });
      const jr = runner({ timeoutMs: 400 });
      const r = await jr.run({ ...PUSH, kind: 'pull' }, null);
      expect(r.outcome).toMatchObject({ ok: false });
      await new Promise((res) => setTimeout(res, 100));
      expect(seen).toEqual([]);
      expect(gh.revoked).toHaveLength(1);
      expect(jr.active()).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('stopAll (wsd stops): every running job is killed and its token revoked at once', async () => {
    program = (ctx) => ctx.stdin.resume(); // never answers
    const jr = runner({ timeoutMs: 60_000 });
    const a = jr.run(PUSH, Readable.from([Buffer.from('bundle')]));
    const b = jr.run({ ...PUSH, user: 1002, userToken: 'ghu_other', repoId: 555 }, Readable.from([Buffer.from('bundle')])).catch(() => null);
    await new Promise((r) => setTimeout(r, 200));
    expect(jr.active()).toBeGreaterThanOrEqual(1);
    const t0 = performance.now();
    await jr.stopAll(5000);
    expect(performance.now() - t0).toBeLessThan(5000);
    expect((await a).outcome).toMatchObject({ ok: false });
    await b;
    expect(jr.active()).toBe(0);
    expect(gh.revoked.length).toBe(gh.minted.length);
    expect(fake.containers.size).toBe(0);
  });

  it('an aborted request kills the job', async () => {
    program = (ctx) => ctx.stdin.resume();
    const jr = runner();
    const ac = new AbortController();
    const p = jr.run(PUSH, Readable.from([Buffer.from('bundle')]), ac.signal);
    await new Promise((r) => setTimeout(r, 200));
    ac.abort();
    expect((await p).outcome).toMatchObject({ ok: false });
    expect(fake.containers.size).toBe(0);
    expect(gh.revoked).toHaveLength(1);
  });

  it('a job that prints garbage is a failure, never a success', async () => {
    program = (ctx) => {
      ctx.stdin.resume();
      ctx.stdout('{"ok":true,"bundleBytes":5}\nhello');
      setImmediate(() => ctx.exit(0));
    };
    const jr = runner();
    expect((await jr.run({ ...PUSH, kind: 'pull' }, null)).outcome).toMatchObject({ ok: false, code: 'failed', error: expect.stringMatching(/invalid result/) });
  });
});

d('jobs through the process backend transport (cloud mode is Linux-only (spec §13))', () => {
  let w: GitWorld;
  let gh: MiniGithub;
  beforeEach(async () => {
    w = await makeGitWorld();
    w.bare('skmp/synth');
    gh = await startMiniGithub({ appId: 42, publicKeyPem: KEYS.publicKeyPem, users: [{ token: USER_TOKEN, id: 1001, login: 'skmp' }], installations: [{ id: 77, repos: [{ id: 555, fullName: 'skmp/synth', push: true }] }], gitRoot: w.root });
  });
  afterEach(async () => {
    await gh.close();
    await w.close();
  });

  it("a job child gets none of the gateway's environment (only PATH, TMPDIR and the launcher's own additions)", async () => {
    const saved = process.env.HALUGRAPH_DEV_GITHUB_CLIENT_SECRET;
    process.env.HALUGRAPH_DEV_GITHUB_CLIENT_SECRET = 'secret-must-not-leak';
    try {
      const t = processJobTransport({
        workRoot: path.join(w.dir, 'envjobs'),
        command: () => ({ command: process.execPath, args: ['-e', 'process.stdout.write(JSON.stringify(Object.keys(process.env)))'], env: { HALUGRAPH_FROM_SOURCE: '1' } }),
      });
      const job = await t.start({ seq: 7, user: 1001, k: 'ab' });
      job.stdin.end();
      const keys = JSON.parse((await collect(job.stdout)).toString()) as string[];
      await job.done;
      await job.cleanup();
      expect(keys.filter((k) => !['PATH', 'TMPDIR', 'HALUGRAPH_FROM_SOURCE'].includes(k))).toEqual([]);
      expect(keys).toContain('HALUGRAPH_FROM_SOURCE');
    } finally {
      if (saved === undefined) delete process.env.HALUGRAPH_DEV_GITHUB_CLIENT_SECRET;
      else process.env.HALUGRAPH_DEV_GITHUB_CLIENT_SECRET = saved;
    }
  });

  it('runs halugraph-cloud job (bin/halugraph-cloud.js) as a child, then removes its folder', async () => {
    const workRoot = path.join(w.dir, 'jobs');
    const commands: string[][] = [];
    const jr = createJobRunner({
      gitUrl: gh.url,
      insecureHttp: true,
      githubApp: createGithubApp({ appId: 42, privateKeyPem: KEYS.privateKeyPem, apiUrl: gh.url, clock }),
      transport: processJobTransport({
        workRoot,
        command: (sub) => {
          commands.push(sub);
          return cloudCommand(sub); // the real launcher: node bin/halugraph-cloud.js job --work-dir <temp>
        },
      }),
      maxConcurrent: 2,
      clock,
    });
    const src = w.source('synth');
    const head = w.git(src, ['rev-parse', 'HEAD']);
    const { outcome } = await jr.run(PUSH, Readable.from([w.bundle(src, 'refs/heads/main')]));
    expect(outcome).toEqual({ ok: true, old: null, new: head });
    expect(commands).toEqual([['job', '--work-dir', expect.stringMatching(/jobs[/\\]job-/)]]);
    expect(await fsp.readdir(workRoot)).toEqual([]);
    expect(gh.revoked).toHaveLength(1);
    const pulled = await jr.run({ ...PUSH, kind: 'pull' }, null);
    expect(pulled.outcome).toMatchObject({ ok: true, new: head });
    expect((await collect(pulled.bundle!)).length).toBeGreaterThan(50);
    await new Promise((r) => setTimeout(r, 100));
    expect(await fsp.readdir(workRoot)).toEqual([]);
  });
});
