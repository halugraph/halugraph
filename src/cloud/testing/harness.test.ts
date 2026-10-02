import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseAcl } from '../auth/acl';
import { HALUGRAPH_VERSION } from '../../shared/version';
import { verifyPassword } from '../auth/passwords';
import { parseHlgYaml } from '../../shared/yaml';
import { defaultAclYaml, descendantProcesses, freePort, HARNESS_PASSWORD_N, harnessConfig, passwordAclYaml, retainedArrayBuffers, seedTemplateRepo, startCloudHarness, startPauseRelay, waitForStall, type HarnessTemplate } from './harness';

const linuxOnly = process.platform === 'win32';

describe('harness configuration', () => {
  it('writes an ACL the identity area accepts: every user pinned by id, admins marked', () => {
    const yaml = defaultAclYaml(
      [
        { id: 1001, login: 'alice' },
        { id: 1002, login: 'bob' },
      ],
      ['alice'],
    );
    const parsed = parseAcl(yaml, { quotaGb: 200, cpus: 8, memoryGb: 12, pids: 8192, maxProjects: 100, maxRunningProjects: 8 });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.acl.users.map((u) => [u.github, u.id, u.role])).toEqual([
        ['alice', 1001, 'admin'],
        ['bob', 1002, 'user'],
      ]);
    }
    expect(parseAcl(defaultAclYaml([], []), { quotaGb: 200, cpus: 8, memoryGb: 12, pids: 8192, maxProjects: 100, maxRunningProjects: 8 }).ok).toBe(true);
  });

  it('auth: password — writes a password file the identity area accepts: login, a scrypt hash, admins marked; no hash without a password', async () => {
    const limitsMax = { quotaGb: 200, cpus: 8, memoryGb: 12, pids: 8192, maxProjects: 100, maxRunningProjects: 8 };
    const yaml = await passwordAclYaml(
      [
        { id: 1, login: 'alice', password: 'alice pässword ✨' },
        { id: 2, login: 'bob', password: 'bob-password' },
        { id: 3, login: 'carol' },
      ],
      ['alice'],
    );
    const parsed = parseAcl(yaml, limitsMax, 'password');
    expect(parsed.ok, JSON.stringify(parsed)).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.acl.users.map((u) => [u.login, u.role, u.github, u.id])).toEqual([
      ['alice', 'admin', undefined, undefined],
      ['bob', 'user', undefined, undefined],
      ['carol', 'user', undefined, undefined],
    ]);
    const [alice, bob, carol] = parsed.acl.users;
    expect(alice.password).toMatch(new RegExp(`^scrypt\\$${HARNESS_PASSWORD_N}\\$8\\$1\\$`));
    expect(await verifyPassword(alice.password!, 'alice pässword ✨')).toBe(true);
    expect(await verifyPassword(alice.password!, 'bob-password')).toBe(false);
    expect(await verifyPassword(bob.password!, 'bob-password')).toBe(true);
    expect(carol.password).toBeUndefined();
    // a GitHub ACL is not a password file (and the other way round)
    expect(parseAcl(defaultAclYaml([{ id: 1, login: 'alice' }], []), limitsMax, 'password').ok).toBe(false);
    expect(parseAcl(yaml, limitsMax, 'github').ok).toBe(false);
    expect(parseAcl(await passwordAclYaml([], []), limitsMax, 'password').ok).toBe(true);
  });

  it('builds a process-backend config on hlg.localhost with previews on hlgpv.localhost (same port)', () => {
    const c = harnessConfig({ port: 4321, dataDir: '/tmp/d d', aclPath: '/tmp/acl.yaml', githubUrl: 'http://127.0.0.1:9' });
    expect(c).toMatchObject({
      publicUrl: 'http://hlg.localhost:4321',
      previewDomain: 'hlgpv.localhost',
      previewPort: 4321,
      listen: { kind: 'tcp', host: '127.0.0.1', port: 4321 },
      backend: 'process',
      insecureDev: true,
      github: { apiUrl: 'http://127.0.0.1:9', webUrl: 'http://127.0.0.1:9', gitUrl: 'http://127.0.0.1:9' },
      version: `${HALUGRAPH_VERSION}-dev`,
    });
    expect(c.github.apiUrl).not.toBe('https://api.github.com');
    const o = harnessConfig({ port: 1, dataDir: '/d', aclPath: '/a', githubUrl: 'http://x', overrides: { idle: { stopAfterMin: 1, unattendedMaxH: 8 }, capacity: { maxConcurrentJobs: 1 } as never } });
    expect(o.idle).toEqual({ stopAfterMin: 1, unattendedMaxH: 8 });
    expect(o.capacity).toMatchObject({ maxConcurrentJobs: 1, maxRunningWorkspaces: 6 });
  });

  it('finds free ports', async () => {
    const p = await freePort();
    expect(p).toBeGreaterThan(0);
    expect(p).toBeLessThan(65536);
  });
});

describe.skipIf(linuxOnly)('the harness — cloud mode is Linux-only (spec §13)', () => {
  it('signs a user in through the fake GitHub and leaves nothing running', async () => {
    const h = await startCloudHarness({ users: [{ id: 1001, login: 'alice', name: 'Alice' }], admins: ['alice'] });
    try {
      expect(h.url).toBe(`http://hlg.localhost:${h.port}`);
      const alice = await h.signIn('alice');
      expect(alice.cookie).toMatch(/^hlg_session=/);
      const me = await alice.get('/_/api/me');
      expect(me.status).toBe(200);
      expect(me.json()).toMatchObject({ user: { id: 1001, login: 'alice', role: 'admin' }, workspace: { status: 'stopped' } });
      await expect(h.signIn('mallory')).rejects.toThrow();
    } finally {
      await h.close();
    }
    expect(descendantProcesses().filter((p) => /halugraph-cloud|git http-backend/.test(p.args))).toEqual([]);
  }, 60_000);
});

describe.skipIf(linuxOnly)('template repositories of the harness (spec §13.8, §13.11) — cloud mode is Linux-only (spec §13)', () => {
  const cleanEnv = (home: string): NodeJS.ProcessEnv => ({ PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', LC_ALL: 'C' });
  const git = (cwd: string, home: string, ...args: string[]) => execFileSync('git', args, { cwd, env: cleanEnv(home), encoding: 'utf8' }).trim();

  it('seedTemplateRepo: a project (halugraph init, then the files), plain files (with links), another default branch', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg harness tpl ü-'));
    try {
      const project = path.join(dir, 'templates', 'hw.git');
      await seedTemplateRepo(project, { id: 'hw', title: 'Hello world', description: 'A greeting.', content: { kind: 'project', files: { 'README.md': '# hi\n', 'link': { symlink: 'README.md' } } } });
      expect(git(project, dir, 'symbolic-ref', 'HEAD')).toBe('refs/heads/main');
      expect(git(project, dir, 'log', '--format=%s', 'main').split('\n')).toEqual(['template files', 'halugraph: initialize project']);
      expect(parseHlgYaml(git(project, dir, 'show', 'main:.hlg')).value).toMatchObject({ name: 'Hello world', description: 'A greeting.' });
      expect(git(project, dir, 'show', 'main:README.md')).toBe('# hi');
      expect(git(project, dir, 'ls-tree', 'main', 'link')).toMatch(/^120000 blob /);
      expect(git(project, dir, 'ls-tree', '--name-only', 'main')).toContain('graphs');

      const named = path.join(dir, 'templates', 'named.git');
      await seedTemplateRepo(named, { id: 'named', title: 'T', description: 'D', content: { kind: 'project', name: 'haluworld', description: 'Its own words.' }, defaultBranch: 'trunk', branch: 'stable' });
      expect(git(named, dir, 'symbolic-ref', 'HEAD')).toBe('refs/heads/trunk');
      expect(parseHlgYaml(git(named, dir, 'show', 'trunk:.hlg')).value).toMatchObject({ name: 'haluworld', description: 'Its own words.' });
      expect(git(named, dir, 'rev-parse', 'stable')).toBe(git(named, dir, 'rev-parse', 'trunk'));
      expect(git(named, dir, 'log', '--format=%s', 'trunk').split('\n')).toEqual(['halugraph: initialize project']);

      const files = path.join(dir, 'templates', 'files.git');
      await seedTemplateRepo(files, { id: 'files', title: 'F', description: 'D', content: { kind: 'files', files: { 'README.md': 'nothing here\n' } } });
      expect(git(files, dir, 'ls-tree', '--name-only', 'main')).toBe('README.md');

      const missing = path.join(dir, 'templates', 'missing.git');
      await seedTemplateRepo(missing, { id: 'missing', title: 'M', description: 'D', content: { kind: 'missing' } });
      expect(fs.existsSync(missing)).toBe(false);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('templates: served anonymously on loopback and listed in project_templates (both auth kinds); none → templateGit null', async () => {
    const templates: HarnessTemplate[] = [
      { id: 'haluworld', title: 'haluworld', description: 'Hello, world.' },
      { id: 'gone', title: 'Gone', description: 'Nothing there.', content: { kind: 'missing' }, branch: 'stable' },
    ];
    for (const auth of ['github', 'password'] as const) {
      const h = await startCloudHarness({ auth, users: [{ id: 1001, login: 'alice', password: 'alice-password' }], templates });
      try {
        expect(h.templateGit).not.toBeNull();
        const { url, root } = h.templateGit!;
        expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        expect(h.config.projectTemplates).toEqual([
          { id: 'haluworld', title: 'haluworld', description: 'Hello, world.', repo: `${url}/templates/haluworld.git` },
          { id: 'gone', title: 'Gone', description: 'Nothing there.', repo: `${url}/templates/gone.git`, branch: 'stable' },
        ]);
        expect(fs.existsSync(path.join(root, 'templates', 'haluworld.git', 'HEAD'))).toBe(true);
        expect(fs.existsSync(path.join(root, 'templates', 'gone.git'))).toBe(false);
        // a public clone works without credentials (git against the in-process server: never execFileSync, which would deadlock)
        const out = path.join(root, '..', `clone-${auth}`);
        await promisify(execFile)('git', ['clone', '--quiet', `${url}/templates/haluworld.git`, out], { env: { ...cleanEnv(root), GIT_TERMINAL_PROMPT: '0' } });
        expect(parseHlgYaml(fs.readFileSync(path.join(out, '.hlg'), 'utf8')).value.name).toBe('haluworld');
        const me = await (await h.signIn('alice')).get('/_/api/me');
        expect(me.json().projectTemplates).toEqual([
          { id: 'haluworld', title: 'haluworld', description: 'Hello, world.' },
          { id: 'gone', title: 'Gone', description: 'Nothing there.' },
        ]);
      } finally {
        await h.close();
      }
      expect(fs.existsSync(h.templateGit!.root)).toBe(false);
      expect(descendantProcesses().filter((p) => /halugraph-cloud|git http-backend/.test(p.args))).toEqual([]);
    }
    const plain = await startCloudHarness({ users: [{ id: 1001, login: 'alice' }] });
    try {
      expect(plain.templateGit).toBeNull();
      expect(plain.config.projectTemplates ?? []).toEqual([]);
    } finally {
      await plain.close();
    }
  }, 120_000);

  it('an explicit config.projectTemplates wins over the served ones (tests of odd URLs)', async () => {
    const own = [{ id: 'odd', title: 'Odd', description: 'An odd URL.', repo: 'http://127.0.0.1:1/templates/odd.git' }];
    const h = await startCloudHarness({ users: [{ id: 1001, login: 'alice' }], templates: [{ id: 'haluworld', title: 'haluworld', description: 'Hello.' }], config: { projectTemplates: own } });
    try {
      expect(h.config.projectTemplates).toEqual(own);
      expect(h.templateGit).not.toBeNull();
    } finally {
      await h.close();
    }
  }, 60_000);
});

describe.skipIf(linuxOnly)('the harness with auth: password — cloud mode is Linux-only (spec §13)', () => {
  it('has no GitHub at all, signs a user in with the password through the sign-in screen, and leaves nothing running', async () => {
    const h = await startCloudHarness({ auth: 'password', users: [{ id: 1, login: 'alice', password: 'alice-password' }, { id: 2, login: 'bob' }], admins: ['alice'] });
    try {
      expect(h.github).toBeNull();
      expect(h.config).toMatchObject({ auth: 'password', github: { apiUrl: 'https://github.invalid' } });
      expect(h.gateway.deps.secrets.githubClientSecret).toBeUndefined();
      const alice = await h.signIn('alice');
      expect(alice.cookie).toMatch(/^hlg_session=/);
      expect(alice.redirect).toBe('/alice/');
      const me = await alice.get('/_/api/me');
      expect(me.json()).toMatchObject({ auth: 'password', user: { login: 'alice', role: 'admin' }, workspace: { status: 'stopped' } });
      await expect(h.signIn('alice', 'wrong-password')).rejects.toThrow(/refused \(401\)/);
      await expect(h.signIn('bob')).rejects.toThrow(/no password for bob/);
      await expect(h.signIn('bob', 'anything-at-all')).rejects.toThrow(/refused \(401\)/);
      expect((await h.tryPassword('alice', 'alice-password', { ip: '192.0.2.1' })).status).toBe(200);
    } finally {
      await h.close();
    }
    expect(descendantProcesses().filter((p) => /halugraph-cloud|git http-backend/.test(p.args))).toEqual([]);
  }, 60_000);
});

describe('load-robust measurements', () => {
  it('retainedArrayBuffers counts the Buffers held, not the garbage left for the next GC', async () => {
    const base = await retainedArrayBuffers();
    for (let i = 0; i < 400; i++) Buffer.allocUnsafeSlow(64 * 1024).fill(1); // 25 MiB of garbage
    expect((await retainedArrayBuffers()) - base).toBeLessThan(4 * 1024 * 1024);
    const held = Array.from({ length: 160 }, () => Buffer.allocUnsafeSlow(64 * 1024).fill(2)); // 10 MiB held
    expect((await retainedArrayBuffers()) - base).toBeGreaterThan(9 * 1024 * 1024);
    expect(held).toHaveLength(160);
  });

  it('waitForStall: a blocked sender whose progress stops is stalled; one that reaches the limit is not', async () => {
    let n = 0;
    const moving = setInterval(() => n++, 1);
    const reached = await waitForStall({ progress: () => n, blocked: () => true, limit: 30, intervalMs: 5 });
    clearInterval(moving);
    expect(reached.stalled).toBe(false);
    expect(reached.progress).toBeGreaterThanOrEqual(30);
    expect(await waitForStall({ progress: () => 7, blocked: () => true, limit: 100, intervalMs: 1 })).toEqual({ stalled: true, progress: 7 });
    // not blocked (the stream does not wait for 'drain'): never a stall, only the timeout ends it
    expect(await waitForStall({ progress: () => 7, blocked: () => false, limit: 100, intervalMs: 1, timeoutMs: 50 })).toEqual({ stalled: false, progress: 7 });
  });
});

describe.skipIf(linuxOnly)('startPauseRelay — cloud mode is Linux-only (spec §13)', () => {
  it('relays both ways, holds the connection that sends the marker until released', async () => {
    const got: Buffer[] = [];
    const echo = net.createServer((s) => {
      s.on('data', (d) => {
        got.push(d);
        s.write(d);
      });
      s.on('error', () => {});
    });
    await new Promise<void>((r) => echo.listen(0, '127.0.0.1', () => r()));
    const relay = await startPauseRelay();
    relay.target = { host: '127.0.0.1', port: (echo.address() as net.AddressInfo).port };
    const c = net.connect(relay.port, '127.0.0.1');
    let back = '';
    c.on('data', (d) => (back += d.toString()));
    try {
      c.write('hello');
      await vi.waitFor(() => expect(back).toBe('hello'));
      const held = relay.holdOn('PUT /p/');
      c.write('xx PUT /p/x yy');
      await held;
      await vi.waitFor(() => expect(Buffer.concat(got).toString()).toBe('helloxx PUT /p/x yy'));
      c.write('after');
      await new Promise((r) => setTimeout(r, 50));
      expect(Buffer.concat(got).toString()).toBe('helloxx PUT /p/x yy');
      relay.release();
      await vi.waitFor(() => expect(Buffer.concat(got).toString()).toBe('helloxx PUT /p/x yyafter'));
      // a marker split across two writes is found too
      const again = relay.holdOn('MARK');
      c.write('..MA');
      await new Promise((r) => setTimeout(r, 20));
      c.write('RK..');
      await again;
      relay.release();
    } finally {
      c.destroy();
      await relay.close();
      await new Promise((r) => echo.close(r));
    }
  });
});
