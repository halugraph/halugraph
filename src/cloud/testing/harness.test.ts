import net from 'node:net';
import { parseAcl } from '../auth/acl';
import { HALUGRAPH_VERSION } from '../../shared/version';
import { verifyPassword } from '../auth/passwords';
import { defaultAclYaml, descendantProcesses, freePort, HARNESS_PASSWORD_N, harnessConfig, passwordAclYaml, retainedArrayBuffers, startCloudHarness, startPauseRelay, waitForStall } from './harness';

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
