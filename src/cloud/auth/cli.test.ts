import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { CloudConfig, WsdApi } from '../contracts';
import { WsdError } from '../wsd/protocol';
import { createAuditLog } from './audit';
import { runAclCli, runAuditCli, runUsersCli, wsdAdminSocket, type CliIo } from './cli';
import { drainHostAudit, hostAuditDir } from './hostAudit';
import { readRevocation, requestRevocation } from './revoke';
import { createSessionStore } from './sessions';
import { testConfig } from './testConfig';
import { fakePrivileges } from './testPrivileges';
import { fakeClock } from './testTimers';
import { createUserStore } from './users';

const LINUX_ONLY = process.platform === 'win32';
/** Root reads and writes 0000 files and folders: the "root-only before / owner-only after the drop" checks need a normal user. */
const AS_ROOT = process.getuid?.() === 0;
const KEY = new Uint8Array(32).fill(5);
let dataDir: string;
let config: CloudConfig;
let out: string[];
let err: string[];
let io: CliIo;

beforeEach(async () => {
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg cli-'));
  config = testConfig({ dataDir, aclPath: path.join(dataDir, 'acl.yaml') });
  out = [];
  err = [];
  io = {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    clock: fakeClock(),
    loadConfig: async (p) => {
      if (p !== '/etc/halugraph/cloud.yaml' && p !== 'my cloud.yaml') throw new Error(`cannot read ${p}`);
      return config;
    },
    loadSecrets: async () => ({ githubClientSecret: 'x', sessionKey: KEY }),
  };
});
afterEach(async () => {
  await fsp.rm(dataDir, { recursive: true, force: true });
});

const text = () => out.join('');
const errText = () => err.join('');

describe.skipIf(LINUX_ONLY)('halugraph-cloud acl check — cloud mode is Linux-only (spec §13)', () => {
  it('prints the parsed list of the installed ACL', async () => {
    fs.writeFileSync(config.aclPath, 'version: 1\nusers:\n  - github: skmp\n    id: 1234567\n    role: admin\n  - github: some-artist\n    quota_gb: 100\n', { mode: 0o640 });
    expect(await runAclCli(['check'], io)).toBe(0);
    expect(text()).toMatch(/acl\.yaml: valid \(2 users, sha256 [0-9a-f]{64}\)/);
    expect(text()).toMatch(/skmp\s+id 1234567\s+admin/);
    expect(text()).toMatch(/some-artist\s+no id\s+user\s+quota_gb=100/);
    // also with the subcommand name in front, as the dispatcher may pass it
    out = [];
    expect(await runAclCli(['acl', 'check', '--config', 'my cloud.yaml'], io)).toBe(0);
    expect(text()).toContain('valid');
  });

  it('prints the error with line:column and exits 1', async () => {
    fs.writeFileSync(config.aclPath, 'version: 1\nusers:\n  - github: a\n    quota: 5\n', { mode: 0o640 });
    expect(await runAclCli(['check'], io)).toBe(1);
    expect(errText()).toContain(`${config.aclPath}:4:5: unknown key "quota"`);
  });

  it('checks a draft file given as an argument (schema only, with a note about owner and mode)', async () => {
    const draft = path.join(dataDir, 'draft acl.yaml');
    fs.writeFileSync(draft, 'version: 1\nusers:\n  - github: x\n', { mode: 0o666 });
    expect(await runAclCli(['check', draft], io)).toBe(0);
    expect(text()).toContain('owner and mode are not checked');
    fs.writeFileSync(draft, 'version: 1\nusers:\n  - github: x\n    cpus: 99\n');
    expect(await runAclCli(['check', draft], io)).toBe(1);
    expect(errText()).toMatch(/draft acl\.yaml:4:11: cpus must be/);
  });

  it('--json prints machine-readable output', async () => {
    fs.writeFileSync(config.aclPath, 'version: 1\nusers:\n  - github: x\n', { mode: 0o640 });
    expect(await runAclCli(['check', '--json'], io)).toBe(0);
    expect(JSON.parse(text())).toMatchObject({ ok: true, users: [{ github: 'x', role: 'user' }] });
  });

  it('reports a configuration it cannot read, and unknown subcommands', async () => {
    expect(await runAclCli(['check', '--config', '/nope.yaml'], io)).toBe(1);
    expect(errText()).toContain('cannot read /nope.yaml');
    expect(await runAclCli(['frobnicate'], io)).toBe(2);
    expect(await runAclCli(['--help'], io)).toBe(0);
  });
});

describe.skipIf(LINUX_ONLY)('halugraph-cloud users — cloud mode is Linux-only (spec §13)', () => {
  async function seed() {
    fs.writeFileSync(config.aclPath, 'version: 1\nusers:\n  - github: skmp\n    id: 1\n    role: admin\n', { mode: 0o640 });
    const users = createUserStore({ dataDir, clock: io.clock! });
    await users.upsertOnLogin({ id: 1, login: 'skmp' });
    await users.upsertOnLogin({ id: 2, login: 'artist' });
    return users;
  }

  it('list shows every profile with its number and ACL standing', async () => {
    await seed();
    expect(await runUsersCli(['list'], io)).toBe(0);
    expect(text()).toMatch(/1\s+skmp\s+1\s+admin/);
    expect(text()).toMatch(/2\s+artist\s+2\s+not in the ACL/);
    out = [];
    expect(await runUsersCli(['list', '--json'], io)).toBe(0);
    expect(JSON.parse(text())).toMatchObject({ users: [{ id: 1, login: 'skmp', seq: 1, acl: 'admin' }, { id: 2, login: 'artist', acl: 'denied' }] });
  });

  it('revoke leaves a marker for the gateway and touches no session', async () => {
    await seed();
    const sessions = createSessionStore({ dataDir, clock: io.clock!, config });
    const s = await sessions.create(2, {});
    expect(await runUsersCli(['revoke', 'Artist'], io)).toBe(0);
    expect(await readRevocation(dataDir, 2)).toMatchObject({ id: 2, login: 'artist', kind: 'revoke' });
    expect(text()).toContain('within 15 s');
    expect(await sessions.get(s.cookieValue)).not.toBeNull();
    expect(await runUsersCli(['revoke', 'nobody'], io)).toBe(1);
    expect(errText()).toContain('no user nobody');
    expect(await runUsersCli(['revoke'], io)).toBe(2);
  });

  it('rebind parks the login and asks the gateway to end the old owner’s sessions', async () => {
    const users = await seed();
    expect(await runUsersCli(['rebind', 'artist'], io)).toBe(0);
    expect(await users.byLogin('artist')).toBeNull();
    expect(await readRevocation(dataDir, 2, 'rebind')).toMatchObject({ kind: 'rebind' });
    expect(await runUsersCli(['rebind', 'artist'], io)).toBe(1);
  });

  it('revoke --id <n> works when the profile cannot be read (a damaged profile names --id) (finding #14)', async () => {
    await seed();
    const file = path.join(dataDir, 'users', '2', 'profile.json');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"schema": 1', '"schema": 2'));
    expect(await runUsersCli(['revoke', 'artist'], io)).toBe(1);
    expect(errText()).toContain(file);
    expect(errText()).toContain('--id 2');
    expect(await runUsersCli(['revoke', '--id', '2'], io)).toBe(0);
    expect(await readRevocation(dataDir, 2)).toMatchObject({ id: 2, kind: 'revoke' });
    expect(await runUsersCli(['revoke', '--id', '0'], io)).toBe(2);
    expect(await runUsersCli(['revoke', 'artist', '--id', '2'], io)).toBe(2);
    // list names the profile it cannot read instead of failing
    out = [];
    expect(await runUsersCli(['list'], io)).toBe(0);
    expect(text()).toMatch(/2\s+.*cannot be used.*newer/);
  });

  it('a login no readable profile holds while a profile has no readable text: "no user" lists that profile with the --id hint (round 4)', async () => {
    await seed();
    const file = path.join(dataDir, 'users', '2', 'profile.json');
    for (const damage of ['', '\u00ff\u00fe garbage', '{"schema":1,"id":2,"lo']) {
      fs.writeFileSync(file, damage);
      err = [];
      expect(await runUsersCli(['revoke', 'artist'], io)).toBe(1);
      expect(errText()).toContain('no user artist');
      expect(errText()).toContain(file);
      expect(errText()).toContain('halugraph-cloud users revoke --id 2');
    }
    // a profile whose login can be read and is another is not listed
    fs.writeFileSync(file, JSON.stringify({ schema: 2, id: 2, login: 'zed' }));
    err = [];
    expect(await runUsersCli(['revoke', 'artist'], io)).toBe(1);
    expect(errText()).toContain('no user artist');
    expect(errText()).not.toContain('--id');
  });

  describe.skipIf(AS_ROOT)('as root: what needs root first, then the data folder’s owner (D6, finding #11; not run as root: root ignores the 0000 modes)', () => {
    /** data_dir's folders open only after the drop, the ACL only before it. */
    function lockDown(...dirs: string[]) {
      for (const d of dirs) fs.chmodSync(d, 0);
      const priv = fakePrivileges(0, () => {
        for (const d of dirs) fs.chmodSync(d, 0o700);
        fs.chmodSync(config.aclPath, 0);
      });
      const restore = () => {
        for (const d of dirs) fs.chmodSync(d, 0o700);
        fs.chmodSync(config.aclPath, 0o640);
      };
      return { priv, restore };
    }
    const dropped = (uid = fs.statSync(dataDir).uid, gid = fs.statSync(dataDir).gid) => [`setgroups ${gid}`, `setgid ${gid}`, `setuid ${uid}`];

    it('users list', async () => {
      await seed();
      const { priv, restore } = lockDown(path.join(dataDir, 'users'));
      try {
        expect(await runUsersCli(['list'], { ...io, privileges: priv })).toBe(0);
      } finally {
        restore();
      }
      expect(priv.calls).toEqual(dropped());
      expect(text()).toMatch(/1\s+skmp\s+1\s+admin/);
    });

    it('users revoke and rebind', async () => {
      await seed();
      fs.mkdirSync(path.join(dataDir, 'gateway'));
      for (const cmd of ['revoke', 'rebind']) {
        const { priv, restore } = lockDown(path.join(dataDir, 'users'), path.join(dataDir, 'gateway'));
        try {
          expect(await runUsersCli([cmd, 'artist'], { ...io, privileges: priv }), errText()).toBe(0);
        } finally {
          restore();
        }
        expect(priv.calls).toEqual(dropped());
      }
      expect(await readRevocation(dataDir, 2)).toMatchObject({ kind: 'revoke' });
    });

    it('a drop that fails stops the command before it touches data_dir', async () => {
      await seed();
      const priv = { ...fakePrivileges(0), setuid: () => undefined };
      expect(await runUsersCli(['revoke', 'artist'], { ...io, privileges: priv })).toBe(1);
      expect(errText()).toContain('could not drop root');
      expect(await readRevocation(dataDir, 2)).toBeNull();
    });

    it('audit verify reads the session key as root, the log as the owner', async () => {
      const log = createAuditLog({ dataDir, key: KEY, clock: io.clock! });
      await log.write({ event: 'a', actor: null, result: 'ok' });
      fs.writeFileSync(config.aclPath, 'version: 1\nusers: []\n', { mode: 0o640 });
      const { priv, restore } = lockDown(path.join(dataDir, 'gateway'));
      let keyReadAfterDrop = false;
      try {
        const code = await runAuditCli(['verify'], {
          ...io,
          privileges: priv,
          loadSecrets: async () => {
            keyReadAfterDrop = priv.dropped();
            return { githubClientSecret: 'x', sessionKey: KEY };
          },
        });
        expect(code, errText()).toBe(0);
      } finally {
        restore();
      }
      expect(keyReadAfterDrop).toBe(false);
      expect(priv.calls).toEqual(dropped());
    });
  });

});

describe.skipIf(LINUX_ONLY)('halugraph-cloud users retire — cloud mode is Linux-only (spec §13)', () => {
  const RETIRED = '/var/lib/halugraph-store/images/retired/2-20261001T120000Z.img';

  async function seed(aclText = 'version: 1\nusers:\n  - github: skmp\n    id: 1\n    role: admin\n') {
    config = { ...config, backend: 'docker', docker: { ...config.docker, wsdSocket: path.join(dataDir, 'wsd.sock') } };
    fs.writeFileSync(config.aclPath, aclText, { mode: 0o640 });
    const users = createUserStore({ dataDir, clock: io.clock! });
    await users.upsertOnLogin({ id: 1, login: 'skmp' });
    await users.upsertOnLogin({ id: 2, login: 'artist' });
    return users;
  }

  function fakeWsd(retire: (user: number) => Promise<string> = async () => RETIRED) {
    const calls: number[] = [];
    let opened = 0;
    let closed = 0;
    const api = {
      async retire(user: number) {
        calls.push(user);
        return retire(user);
      },
      close() {
        closed++;
      },
    } as unknown as WsdApi;
    const factory = async () => {
      opened++;
      return api;
    };
    return { factory, calls, opens: () => opened, closes: () => closed };
  }

  async function auditedEntries() {
    const audit = createAuditLog({ dataDir, key: KEY, clock: io.clock! });
    await drainHostAudit({ dataDir, audit, clock: io.clock!, log: () => undefined });
    return (await audit.read()).entries;
  }

  it('asks wsd to retire the user (stop + image to retired/), and leaves an audit record for the gateway', async () => {
    await seed();
    const wsd = fakeWsd();
    expect(await runUsersCli(['retire', 'Artist'], { ...io, wsd: wsd.factory })).toBe(0);
    expect(wsd.calls).toEqual([2]);
    expect(wsd.closes()).toBe(wsd.opens());
    expect(text()).toContain(`retired artist (GitHub id 2, number 2)`);
    expect(text()).toContain(RETIRED);
    expect(await auditedEntries()).toEqual([
      expect.objectContaining({ event: 'volume-retired', actor: null, target: 'artist (2)', result: 'ok', reason: expect.stringContaining(RETIRED) }),
    ]);
  });

  it('the process backend has no wsd: a clear error, nothing retired or recorded', async () => {
    await seed();
    config = { ...config, backend: 'process' };
    const wsd = fakeWsd();
    expect(await runUsersCli(['retire', 'artist'], { ...io, wsd: wsd.factory })).toBe(1);
    expect(errText()).toMatch(/users retire needs wsd .*docker backend.*process backend/);
    expect(errText()).toContain(path.join(dataDir, 'homes', '2'));
    expect(wsd.opens()).toBe(0);
    expect(fs.existsSync(hostAuditDir(dataDir))).toBe(false);
  });

  it('refuses a user who may still sign in (in the ACL, not revoked); a users revoke lets it go ahead', async () => {
    await seed();
    const wsd = fakeWsd();
    expect(await runUsersCli(['retire', 'skmp'], { ...io, wsd: wsd.factory })).toBe(1);
    expect(errText()).toContain('skmp (GitHub id 1) may still sign in');
    expect(errText()).toContain('halugraph-cloud users revoke skmp');
    expect(wsd.calls).toEqual([]);
    expect(fs.existsSync(hostAuditDir(dataDir))).toBe(false);
    await requestRevocation(dataDir, { id: 1, login: 'skmp', kind: 'revoke' }, io.clock!);
    expect(await runUsersCli(['retire', 'skmp'], { ...io, wsd: wsd.factory })).toBe(0);
    expect(wsd.calls).toEqual([1]);
  });

  it('an invalid ACL cannot tell who may sign in: refused unless the user was revoked', async () => {
    await seed('version: 1\nusers: [\n');
    const wsd = fakeWsd();
    expect(await runUsersCli(['retire', 'artist'], { ...io, wsd: wsd.factory })).toBe(1);
    expect(errText()).toMatch(/is invalid, so halugraph cannot tell whether artist may still sign in/);
    expect(wsd.calls).toEqual([]);
    await requestRevocation(dataDir, { id: 2, login: 'artist', kind: 'revoke' }, io.clock!);
    expect(await runUsersCli(['retire', 'artist'], { ...io, wsd: wsd.factory })).toBe(0);
  });

  it('a wsd refusal is reported (exit 1) and audited as failed', async () => {
    await seed();
    const wsd = fakeWsd(async () => Promise.reject(new WsdError('busy', 'the volume of user 2 is busy')));
    expect(await runUsersCli(['retire', 'artist'], { ...io, wsd: wsd.factory })).toBe(1);
    expect(errText()).toContain('the volume of user 2 is busy');
    expect(wsd.closes()).toBe(wsd.opens());
    expect(await auditedEntries()).toEqual([expect.objectContaining({ event: 'volume-retired', target: 'artist (2)', result: 'failed', reason: expect.stringContaining('busy') })]);
  });

  it('refuses when the audit record cannot be written: wsd is never asked', async () => {
    await seed();
    fs.mkdirSync(path.join(dataDir, 'gateway'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'gateway', 'host-audit'), 'a file where the folder should be');
    const wsd = fakeWsd();
    expect(await runUsersCli(['retire', 'artist'], { ...io, wsd: wsd.factory })).toBe(1);
    expect(errText()).toContain('cannot record users retire in the audit log');
    expect(wsd.calls).toEqual([]);
    expect(wsd.closes()).toBe(wsd.opens());
  });

  it('a wsd without the retire verb is an error; an unknown user or a missing login too', async () => {
    await seed();
    const noRetire = async () => ({ close() {} }) as unknown as WsdApi;
    expect(await runUsersCli(['retire', 'artist'], { ...io, wsd: noRetire })).toBe(1);
    expect(errText()).toContain('this wsd cannot retire');
    expect(await runUsersCli(['retire', 'nobody'], { ...io, wsd: fakeWsd().factory })).toBe(1);
    expect(errText()).toContain('no user nobody');
    expect(await runUsersCli(['retire'], io)).toBe(2);
    expect(await runUsersCli(['--help'], io)).toBe(0);
    expect(text()).toContain('retire <login>');
  });

  it('by default talks to wsd on its admin socket next to docker.wsd_socket, never on wsd.sock (D1)', async () => {
    await seed();
    expect(wsdAdminSocket(config)).toBe(path.join(path.dirname(config.docker.wsdSocket), 'admin.sock'));
    const requests: unknown[] = [];
    const server = net.createServer((sock) => {
      let buf = '';
      sock.on('data', (d) => {
        buf += d.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        requests.push(JSON.parse(buf.slice(0, nl)));
        sock.end(JSON.stringify({ ok: true, retiredAs: RETIRED }) + '\n');
      });
    });
    await new Promise<void>((r) => server.listen(wsdAdminSocket(config), () => r()));
    try {
      expect(await runUsersCli(['retire', 'artist'], io)).toBe(0);
      expect(requests).toEqual([{ verb: 'retire', user: 2 }]);
      expect(text()).toContain(RETIRED);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it.skipIf(AS_ROOT)('as root it connects to the admin socket before the drop and asks after it (D1, D6; not run as root)', async () => {
    await seed();
    await requestRevocation(dataDir, { id: 2, login: 'artist', kind: 'revoke' }, io.clock!);
    const sock = wsdAdminSocket(config);
    const requests: unknown[] = [];
    const server = net.createServer((c) => {
      let buf = '';
      c.on('data', (d) => {
        buf += d.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        requests.push(JSON.parse(buf.slice(0, nl)));
        c.end(JSON.stringify({ ok: true, retiredAs: RETIRED }) + '\n');
      });
    });
    await new Promise<void>((r) => server.listen(sock, () => r()));
    const users = path.join(dataDir, 'users');
    const gateway = path.join(dataDir, 'gateway');
    fs.chmodSync(users, 0);
    fs.chmodSync(gateway, 0);
    // after the drop the socket is out of reach (root:root 0600 on a real host)
    const priv = fakePrivileges(0, () => {
      fs.chmodSync(sock, 0);
      fs.chmodSync(users, 0o700);
      fs.chmodSync(gateway, 0o700);
    });
    try {
      expect(await runUsersCli(['retire', 'artist'], { ...io, privileges: priv }), errText()).toBe(0);
      expect(requests).toEqual([{ verb: 'retire', user: 2 }]);
      expect(priv.calls).toHaveLength(3);
      expect(await auditedEntries()).toEqual([expect.objectContaining({ event: 'volume-retired', result: 'ok' })]);
    } finally {
      fs.chmodSync(users, 0o700);
      fs.chmodSync(gateway, 0o700);
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe.skipIf(LINUX_ONLY)('halugraph-cloud audit verify — cloud mode is Linux-only (spec §13)', () => {
  it('verifies the chain with the session key', async () => {
    const log = createAuditLog({ dataDir, key: KEY, clock: io.clock! });
    await log.write({ event: 'a', actor: null, result: 'ok' });
    await log.write({ event: 'b', actor: null, result: 'ok' });
    expect(await runAuditCli(['verify'], io)).toBe(0);
    expect(text()).toContain('audit: ok (2 lines in');
    const dir = path.join(dataDir, 'gateway', 'audit');
    const f = path.join(dir, fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'))[0]);
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('"a"', '"z"'));
    expect(await runAuditCli(['verify'], io)).toBe(1);
    expect(errText()).toMatch(/broken at .*audit-\d{4}-\d{2}\.jsonl:2/);
  });

  it('reads the key from --key-file (raw, base64 or hex)', async () => {
    const log = createAuditLog({ dataDir, key: KEY, clock: io.clock! });
    await log.write({ event: 'a', actor: null, result: 'ok' });
    const keyFile = path.join(dataDir, 'session key');
    for (const content of [Buffer.from(KEY), Buffer.from(Buffer.from(KEY).toString('base64') + '\n'), Buffer.from(Buffer.from(KEY).toString('hex'))]) {
      fs.writeFileSync(keyFile, content);
      out = [];
      expect(await runAuditCli(['verify', '--key-file', keyFile], { ...io, loadSecrets: async () => Promise.reject(new Error('unused')) })).toBe(0);
    }
    fs.writeFileSync(keyFile, 'short');
    expect(await runAuditCli(['verify', '--key-file', keyFile], io)).toBe(1);
    expect(errText()).toContain('32 bytes');
  });
});
