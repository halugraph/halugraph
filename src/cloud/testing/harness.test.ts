import { parseAcl } from '../auth/acl';
import { defaultAclYaml, descendantProcesses, freePort, harnessConfig, startCloudHarness } from './harness';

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
