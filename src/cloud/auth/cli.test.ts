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
import { aclEntryFingerprint, parseAcl } from './acl';
import { readRevocation, requestRevocation, revocationsDir } from './revoke';
import { createSessionStore } from './sessions';
import { testConfig } from './testConfig';
import { fakePrivileges } from './testPrivileges';
import { fakeClock } from './testTimers';
import { createUserStore } from './users';
import { hashPasswordSync, parsePasswordHash, PASSWORD_ID_BASE, verifyPasswordSync } from './passwords';
import type { SecretInput } from './passwordInput';
import { openSiteStore } from '../gateway/sites';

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

/** Published sites of a user (spec §13.13), one 2-byte page each, slug `site-<project id>`. */
async function publishSites(userId: number, projectIds: string[]): Promise<void> {
  const sites = await openSiteStore({ dataDir, clock: fakeClock(), refreshMs: 0 });
  try {
    for (const id of projectIds) {
      const st = await sites.stage(userId, id);
      await st.add('index.html', 2, (async function* () {
        yield Buffer.from('hi');
      })());
      await st.seal({ slug: `site-${id}`, compile: '20261001-120000', skipped: 0 });
      await st.commit({ epoch: sites.ofUser(userId).epoch, makeDefault: false, stillValid: async () => true });
    }
  } finally {
    await sites.close();
  }
}

describe.skipIf(LINUX_ONLY)('halugraph-cloud acl check — cloud mode is Linux-only (spec §13)', () => {
  it('prints the parsed list of the installed ACL', async () => {
    fs.writeFileSync(config.aclPath, 'version: 1\nusers:\n  - github: skmp\n    id: 1234567\n    role: admin\n  - github: some-artist\n    quota_gb: 100\n', { mode: 0o640 });
    expect(await runAclCli(['check'], io)).toBe(0);
    expect(text()).toMatch(/acl\.yaml: valid \(auth: github, 2 users, sha256 [0-9a-f]{64}\)/);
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

/** A stand-in for stdin: a terminal (asked twice) or a pipe (one line); records what was asked. */
function secrets(o: { tty: boolean; answers: string[] }): SecretInput & { asked: string[] } {
  const asked: string[] = [];
  return {
    isTTY: o.tty,
    asked,
    async hidden(prompt) {
      asked.push(prompt);
      return o.answers.shift() ?? '';
    },
    async line() {
      asked.push('(line)');
      return o.answers.shift() ?? '';
    },
  };
}

describe.skipIf(LINUX_ONLY)('halugraph-cloud acl passwd / acl hash, and acl check with auth: password (spec §13.3) — cloud mode is Linux-only (spec §13)', () => {
  const H = hashPasswordSync('alice-demo', { n: 16384 });
  const PW_ACL = `# the demo users
version: 1
users:
  - login: alice
    password: ${H}   # alice-demo
    role: admin
  - login: bob       # no password yet
    quota_gb: 20
`;
  beforeEach(() => {
    config = { ...config, auth: 'password' };
  });
  const installed = () => fs.readFileSync(config.aclPath, 'utf8');
  const hashOf = (yamlText: string, login: string) => new RegExp(`- login: ${login}[^\\n]*\\n(?:\\s+[a-z_]+: .*\\n)*?\\s+password: (scrypt\\S+)`).exec(yamlText)?.[1];

  it('acl hash prints a hash of the password from stdin — no configuration needed — and never the password', async () => {
    io.loadConfig = async () => {
      throw new Error('no cloud.yaml here');
    };
    io.secrets = secrets({ tty: false, answers: ['correct horse battery'] });
    expect(await runAclCli(['hash'], io)).toBe(0);
    const h = text().trim();
    expect(parsePasswordHash(h)).toMatchObject({ ok: true, hash: { n: 32768, r: 8, p: 1 } });
    expect(verifyPasswordSync(h, 'correct horse battery')).toBe(true);
    expect(text() + errText()).not.toContain('correct horse');
  });

  it('acl hash asks twice on a terminal and refuses a mismatch or a short password (exit 1)', async () => {
    io.secrets = secrets({ tty: true, answers: ['correct horse', 'correct horsE'] });
    expect(await runAclCli(['hash'], io)).toBe(1);
    expect(errText()).toMatch(/do not match/);
    err = [];
    io.secrets = secrets({ tty: false, answers: ['short'] });
    expect(await runAclCli(['hash'], io)).toBe(1);
    expect(errText()).toMatch(/at least 8 characters/);
    expect(text()).toBe('');
    expect(await runAclCli(['hash', 'extra'], io)).toBe(2);
  });

  it('acl passwd sets the password of a user in the installed ACL, keeping comments, mode and the rest', async () => {
    fs.writeFileSync(config.aclPath, PW_ACL, { mode: 0o640 });
    fs.chmodSync(config.aclPath, 0o640);
    const sec = secrets({ tty: true, answers: ['bobs-new-password', 'bobs-new-password'] });
    io.secrets = sec;
    expect(await runAclCli(['passwd', 'bob'], io)).toBe(0);
    expect(sec.asked).toEqual(['New password for bob: ', 'Again: ']);
    const after = installed();
    expect(after).toContain('# the demo users');
    expect(after).toContain('# no password yet');
    expect(after).toContain(`password: ${H}   # alice-demo`);
    expect(verifyPasswordSync(hashOf(after, 'bob')!, 'bobs-new-password')).toBe(true);
    expect(fs.statSync(config.aclPath).mode & 0o777).toBe(0o640);
    expect(fs.readdirSync(path.dirname(config.aclPath)).filter((n) => n.includes('acl'))).toEqual(['acl.yaml']);
    expect(text()).toMatch(/set the password of bob in .*acl\.yaml/);
    expect(text() + errText()).not.toContain('bobs-new-password');
    // the result is a valid password ACL
    out = [];
    expect(await runAclCli(['check'], io)).toBe(0);
    expect(text()).toMatch(/valid \(auth: password, 2 users, sha256/);
  });

  it('without a terminal, acl hash and acl passwd say on stderr (one line) that the password is read from stdin — not on a terminal', async () => {
    const NOTE = /^halugraph-cloud: reading the password from standard input \(not a terminal: it is not hidden, and asked once\)\n$/m;
    io.secrets = secrets({ tty: false, answers: ['correct horse battery'] });
    expect(await runAclCli(['hash'], io)).toBe(0);
    expect(errText()).toMatch(NOTE);
    expect(errText().split('\n').filter(Boolean)).toHaveLength(1);
    err = [];
    fs.writeFileSync(config.aclPath, PW_ACL, { mode: 0o640 });
    io.secrets = secrets({ tty: false, answers: ['carols-password'] });
    expect(await runAclCli(['passwd', 'carol'], io)).toBe(0);
    expect(errText()).toMatch(NOTE);
    expect(errText().split('\n').filter(Boolean)).toHaveLength(1);
    err = [];
    io.secrets = secrets({ tty: true, answers: ['correct horse battery', 'correct horse battery'] });
    expect(await runAclCli(['hash'], io)).toBe(0);
    expect(errText()).toBe('');
  });

  it('acl passwd tightens a password file readable by others to 0640 (keeping the owner) and says so; acl check refuses such a file', async () => {
    fs.writeFileSync(config.aclPath, PW_ACL);
    fs.chmodSync(config.aclPath, 0o644);
    expect(await runAclCli(['check'], io)).toBe(1);
    expect(errText()).toMatch(/acl\.yaml: readable by others; a password file must not be \(chmod 0640\)/);
    io.secrets = secrets({ tty: false, answers: ['bobs-new-password'] });
    expect(await runAclCli(['passwd', 'bob'], io)).toBe(0);
    expect(fs.statSync(config.aclPath).mode & 0o777).toBe(0o640);
    expect(text()).toMatch(/mode 0644 → 0640: a password file must not be readable by others/);
    out = [];
    expect(await runAclCli(['check'], io)).toBe(0);
  });

  it('acl passwd adds a new user (with --role admin), from one line of stdin when it is not a terminal', async () => {
    fs.writeFileSync(config.aclPath, PW_ACL, { mode: 0o640 });
    io.secrets = secrets({ tty: false, answers: ['carols-password'] });
    expect(await runAclCli(['passwd', 'Carol', '--role', 'admin'], io)).toBe(0);
    expect(installed()).toMatch(/ {2}- login: carol\n {4}password: scrypt\S+\n {4}role: admin\n$/);
    expect(verifyPasswordSync(hashOf(installed(), 'carol')!, 'carols-password')).toBe(true);
    expect(text()).toMatch(/added carol to .*acl\.yaml \(role admin\)/);
  });

  it('acl passwd --file edits a draft (created 0640 when missing); --role=user', async () => {
    const draft = path.join(dataDir, 'draft acl.yaml');
    io.secrets = secrets({ tty: false, answers: ['erins-password'] });
    expect(await runAclCli(['passwd', 'erin', `--file=${draft}`, '--role=user'], io)).toBe(0);
    expect(fs.statSync(draft).mode & 0o777).toBe(0o640);
    expect(fs.readFileSync(draft, 'utf8')).toMatch(/^version: 1\nusers:\n {2}- login: erin\n {4}password: scrypt\S+\n {4}role: user\n$/);
    expect(text()).toMatch(/created/);
  });

  it('acl passwd never edits an invalid ACL, a GitHub ACL, or the installed ACL of auth: github — and asks for no password then', async () => {
    fs.writeFileSync(config.aclPath, 'version: 1\nusers:\n  - login: a\n    quota_gb: 999\n', { mode: 0o640 });
    const sec = secrets({ tty: false, answers: ['some-password'] });
    io.secrets = sec;
    expect(await runAclCli(['passwd', 'alice'], io)).toBe(1);
    expect(errText()).toMatch(/acl\.yaml:4:15: quota_gb/);
    fs.writeFileSync(config.aclPath, 'version: 1\nusers:\n  - github: skmp\n    id: 1\n', { mode: 0o640 });
    expect(await runAclCli(['passwd', 'alice'], io)).toBe(1);
    expect(errText()).toMatch(/3:5: github: is for auth: github/);
    config = { ...config, auth: 'github' };
    expect(await runAclCli(['passwd', 'alice'], io)).toBe(1);
    expect(errText()).toMatch(/auth: github.*--file/);
    expect(sec.asked).toEqual([]);
    expect(installed()).toBe('version: 1\nusers:\n  - github: skmp\n    id: 1\n');
  });

  it('acl passwd refuses a short password or a mismatch (the file unchanged), a login that is no login, and bad options', async () => {
    fs.writeFileSync(config.aclPath, PW_ACL, { mode: 0o640 });
    io.secrets = secrets({ tty: false, answers: ['short'] });
    expect(await runAclCli(['passwd', 'alice'], io)).toBe(1);
    expect(errText()).toMatch(/at least 8 characters/);
    io.secrets = secrets({ tty: true, answers: ['long enough', 'long enougH'] });
    expect(await runAclCli(['passwd', 'alice'], io)).toBe(1);
    expect(installed()).toBe(PW_ACL);
    io.secrets = secrets({ tty: false, answers: ['long enough'] });
    expect(await runAclCli(['passwd', '../etc'], io)).toBe(1);
    expect(errText()).toMatch(/not a valid login/);
    for (const argv of [['passwd'], ['passwd', 'a', 'b'], ['passwd', 'a', '--role', 'root'], ['passwd', 'a', '--role'], ['passwd', 'a', '--file'], ['check', '--role', 'admin'], ['hash', '--file', 'x']])
      expect(await runAclCli(argv, io), argv.join(' ')).toBe(2);
    expect(installed()).toBe(PW_ACL);
  });

  it('acl passwd refuses a symbolic link (the ACL must be a regular file)', async () => {
    const real = path.join(dataDir, 'real.yaml');
    fs.writeFileSync(real, PW_ACL, { mode: 0o640 });
    fs.symlinkSync(real, config.aclPath);
    io.secrets = secrets({ tty: false, answers: ['long enough'] });
    expect(await runAclCli(['passwd', 'alice'], io)).toBe(1);
    expect(errText()).toMatch(/symbolic link/);
    expect(fs.readFileSync(real, 'utf8')).toBe(PW_ACL);
  });

  it('acl check prints the kind and the users without their hashes (also --json)', async () => {
    fs.writeFileSync(config.aclPath, PW_ACL, { mode: 0o640 });
    expect(await runAclCli(['check'], io)).toBe(0);
    expect(text()).toMatch(/valid \(auth: password, 2 users, sha256 [0-9a-f]{64}\)/);
    expect(text()).toMatch(/alice\s+password set\s+admin/);
    expect(text()).toMatch(/bob\s+no password\s+user\s+quota_gb=20/);
    expect(text()).not.toContain(H.split('$')[5]);
    out = [];
    expect(await runAclCli(['check', '--json'], io)).toBe(0);
    const j = JSON.parse(text()) as { auth: string; users: Record<string, unknown>[] };
    expect(j.auth).toBe('password');
    expect(j.users).toEqual([
      { login: 'alice', password: true, role: 'admin', overrides: {} },
      { login: 'bob', password: false, role: 'user', overrides: { quotaGb: 20 } },
    ]);
    // a password file checked under auth: github is invalid, with the reason
    config = { ...config, auth: 'github' };
    expect(await runAclCli(['check'], io)).toBe(1);
    expect(errText()).toMatch(/acl\.yaml:4:5: login: and password: are for auth: password/);
  });

  it('users list shows password users by login with their ACL standing', async () => {
    fs.writeFileSync(config.aclPath, PW_ACL, { mode: 0o640 });
    const users = createUserStore({ dataDir, clock: io.clock! });
    await users.upsertPasswordLogin('alice');
    await users.upsertPasswordLogin('zed');
    expect(await runUsersCli(['list'], { ...io, privileges: null })).toBe(0);
    expect(text()).toMatch(new RegExp(`${PASSWORD_ID_BASE + 1}\\s+alice\\s+1\\s+admin`));
    expect(text()).toMatch(/zed\s+2\s+not in the ACL/);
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

  it('rebind of a login with published sites prints how many and refuses without --yes (spec §13.13: the host goes with the login)', async () => {
    const users = await seed();
    await publishSites(2, ['aaaaaaaaaaaa', 'bbbbbbbbbbbb']);
    expect(await runUsersCli(['rebind', 'artist'], io)).toBe(1);
    expect(errText()).toMatch(/artist has 2 published site\(s\).*--yes/s);
    expect(await users.byLogin('artist')).not.toBeNull();
    expect(await readRevocation(dataDir, 2, 'rebind')).toBeNull();
    expect(await runUsersCli(['rebind', 'artist', '--yes'], io)).toBe(0);
    expect(text()).toMatch(/2 published site\(s\)/);
    expect(await users.byLogin('artist')).toBeNull();
    // --yes belongs to rebind only
    expect(await runUsersCli(['revoke', 'skmp', '--yes'], io)).toBe(2);
  });

  it('rebind of a login without sites needs no --yes; damaged site storage cannot tell, so it does', async () => {
    const users = await seed();
    await publishSites(1, ['aaaaaaaaaaaa']);
    expect(await runUsersCli(['rebind', 'artist'], io)).toBe(0);
    await users.upsertOnLogin({ id: 3, login: 'third' });
    fs.writeFileSync(path.join(dataDir, 'sites', 'index.json'), '{');
    expect(await runUsersCli(['rebind', 'third'], io)).toBe(1);
    expect(errText()).toMatch(/cannot tell.*--yes/s);
    expect(await runUsersCli(['rebind', 'third', '--yes'], io)).toBe(0);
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

  function parseOk(text: string) {
    const r = parseAcl(text, config.limitsMax);
    if (!r.ok) throw new Error(r.error);
    return r.acl;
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

  it('also unpublishes every site of the user (reason retired), each with a site-unpublished record (spec §13.13)', async () => {
    await seed();
    await publishSites(2, ['aaaaaaaaaaaa', 'bbbbbbbbbbbb']);
    await publishSites(1, ['cccccccccccc']);
    const wsd = fakeWsd();
    expect(await runUsersCli(['retire', 'artist'], { ...io, wsd: wsd.factory })).toBe(0);
    expect(text()).toMatch(/unpublished 2 published site\(s\) of artist/);
    const sites = await openSiteStore({ dataDir, clock: io.clock!, create: false, refreshMs: 0 });
    try {
      expect(sites.ofUser(2).sites).toEqual([]);
      expect(sites.ofUser(1).sites).toHaveLength(1);
      expect(sites.totals().pendingBytes).toBe(4);
    } finally {
      await sites.close();
    }
    const entries = await auditedEntries();
    expect(entries.filter((e) => e.event === 'site-unpublished').map((e) => [e.target, e.result, e.reason?.replace(/^.*: /, '')]).sort()).toEqual([
      ['artist/site-aaaaaaaaaaaa', 'ok', 'retired'],
      ['artist/site-bbbbbbbbbbbb', 'ok', 'retired'],
    ]);
  });

  it('*(featured)* also unpins every pinned work of the user (reason retired), each with a featured-unpin record (spec §13.16)', async () => {
    await seed();
    await publishSites(2, ['aaaaaaaaaaaa', 'bbbbbbbbbbbb']);
    await publishSites(1, ['cccccccccccc']);
    const sites = await openSiteStore({ dataDir, clock: io.clock!, create: false, refreshMs: 0 });
    try {
      for (const [user, id] of [
        [2, 'bbbbbbbbbbbb'],
        [1, 'cccccccccccc'],
        [2, 'aaaaaaaaaaaa'],
      ] as const)
        await sites.pin({ userId: user, projectId: id, by: 'skmp', max: 50 });
    } finally {
      await sites.close();
    }
    expect(await runUsersCli(['retire', 'artist'], { ...io, wsd: fakeWsd().factory })).toBe(0);
    expect(text()).toMatch(/unpinned artist\/site-bbbbbbbbbbbb from the Featured page \(was 1\)/);
    expect(text()).toMatch(/unpinned artist\/site-aaaaaaaaaaaa from the Featured page \(was 3\)/);
    const pins = JSON.parse(fs.readFileSync(path.join(dataDir, 'sites', 'featured.json'), 'utf8')).pins;
    expect(pins.map((p: { userId: number; projectId: string }) => [p.userId, p.projectId])).toEqual([[1, 'cccccccccccc']]);
    const entries = await auditedEntries();
    expect(entries.filter((e) => e.event === 'featured-unpin').map((e) => [e.target, e.result, e.reason?.replace(/^.*: /, '')]).sort()).toEqual([
      ['artist/site-aaaaaaaaaaaa', 'ok', 'retired'],
      ['artist/site-bbbbbbbbbbbb', 'ok', 'retired'],
    ]);
  });

  it('*(featured)* a featured.json that cannot be written is a warning: the retire and the unpublish go on', async () => {
    await seed();
    await publishSites(2, ['aaaaaaaaaaaa']);
    const sites = await openSiteStore({ dataDir, clock: io.clock!, create: false, refreshMs: 0 });
    try {
      await sites.pin({ userId: 2, projectId: 'aaaaaaaaaaaa', by: 'skmp', max: 50 });
    } finally {
      await sites.close();
    }
    // a damaged featured.json is left alone (the gateway reports it): the retire goes on, nothing is unpinned here
    fs.writeFileSync(path.join(dataDir, 'sites', 'featured.json'), '{');
    expect(await runUsersCli(['retire', 'artist'], { ...io, wsd: fakeWsd().factory })).toBe(0);
    expect(text()).toMatch(/unpublished 1 published site\(s\) of artist/);
    expect(fs.readFileSync(path.join(dataDir, 'sites', 'featured.json'), 'utf8')).toBe('{');
    expect((await auditedEntries()).filter((e) => e.event === 'featured-unpin')).toEqual([]);
  });

  it('a retire that fails unpublishes nothing', async () => {
    await seed();
    await publishSites(2, ['aaaaaaaaaaaa']);
    const wsd = fakeWsd(async () => {
      throw new WsdError('busy', 'wsd is busy');
    });
    expect(await runUsersCli(['retire', 'artist'], { ...io, wsd: wsd.factory })).toBe(1);
    const sites = await openSiteStore({ dataDir, clock: io.clock!, create: false, refreshMs: 0 });
    try {
      expect(sites.ofUser(2).sites).toHaveLength(1);
    } finally {
      await sites.close();
    }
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

  it('a revoke whose user’s own ACL entry changed since it was applied no longer counts: retire is refused again, users list shows the ACL standing', async () => {
    await seed();
    await requestRevocation(dataDir, { id: 1, login: 'skmp', kind: 'revoke' }, io.clock!);
    const m = (await readRevocation(dataDir, 1))!;
    const entry = aclEntryFingerprint(parseOk('version: 1\nusers:\n  - github: skmp\n    id: 1\n    role: admin\n'), { id: 1, login: 'skmp' });
    fs.writeFileSync(path.join(revocationsDir(dataDir), '1.json'), JSON.stringify({ ...m, handledAt: m.requestedAt, aclSha256: 'x', aclEntry: entry }));
    // another entry changed: still revoked
    fs.writeFileSync(config.aclPath, 'version: 1\nusers:\n  - github: skmp\n    id: 1\n    role: admin\n  - github: newcomer\n');
    out = [];
    expect(await runUsersCli(['list', '--json'], io)).toBe(0);
    expect((JSON.parse(text()) as { users: { login: string; revoked: boolean }[] }).users.find((u) => u.login === 'skmp')).toMatchObject({ revoked: true });
    // skmp's own entry changed: the marker no longer stands (the gateway removes it at its next sweep)
    fs.writeFileSync(config.aclPath, 'version: 1\nusers:\n  - github: skmp\n    id: 1\n    role: admin\n    quota_gb: 5\n');
    out = [];
    expect(await runUsersCli(['list', '--json'], io)).toBe(0);
    expect((JSON.parse(text()) as { users: { login: string; revoked: boolean }[] }).users.find((u) => u.login === 'skmp')).toMatchObject({ revoked: false });
    const wsd = fakeWsd();
    expect(await runUsersCli(['retire', 'skmp'], { ...io, wsd: wsd.factory })).toBe(1);
    expect(errText()).toContain('skmp (GitHub id 1) may still sign in');
    expect(wsd.calls).toEqual([]);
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
