import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CloudConfig } from '../contracts';
import { createAuditLog } from './audit';
import { runAclCli, runAuditCli, runUsersCli, type CliIo } from './cli';
import { readRevocation } from './revoke';
import { createSessionStore } from './sessions';
import { testConfig } from './testConfig';
import { fakeClock } from './testTimers';
import { createUserStore } from './users';

const LINUX_ONLY = process.platform === 'win32';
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
    expect(await readRevocation(dataDir, 2)).toMatchObject({ kind: 'rebind' });
    expect(await runUsersCli(['rebind', 'artist'], io)).toBe(1);
  });

  it('retire is not available from this area yet', async () => {
    expect(await runUsersCli(['retire', 'artist'], io)).toBe(1);
    expect(errText()).toContain('retire');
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
    const f = path.join(dir, fs.readdirSync(dir)[0]);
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
