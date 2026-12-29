/** The host commands for CD-Keys and the accounts made with them (spec §13.3): `cdkeys`, `users passwd | delete`, and what `users` and `acl passwd` do for them. */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cdKeyProblem, normalizeCdKey } from '../../shared/cdKey';
import { removeTree } from '../../server/testSpawn';
import { signupConfig } from '../config';
import type { CloudConfig, WsdApi } from '../contracts';
import { cloudCommand } from '../entry';
import { WsdError } from '../wsd/protocol';
import { parseSignupFacts, readAccess, signupFacts, type SignupFacts, type SignupFactsResult } from './access';
import { parseAcl, readAclFile } from './acl';
import { createAuditLog } from './audit';
import { parseCdkeysArgs, runCdkeysCli, type CdkeysIo } from './cdkeysCli';
import { runAclCli, runUsersCli, type CliIo } from './cli';
import { drainHostAudit, hostAuditDir } from './hostAudit';
import { hashPasswordSync, verifyPasswordSync } from './passwords';
import type { SecretInput } from './passwordInput';
import { readRevocation } from './revoke';
import { blockAccount, findAccount, findDeleted, findKey, hashCdKey, readSignup, signupFile, type SignupWriteStep } from './signupStore';
import { testConfig } from './testConfig';
import { fakePrivileges } from './testPrivileges';
import { edit, seedAccount, seedKeys, T0 } from './testSignup';
import { fakeClock } from './testTimers';
import { createUserStore } from './users';

const LINUX_ONLY = process.platform === 'win32';
const KEY = new Uint8Array(32).fill(5);
const PW = 'a long password';
const HA = hashPasswordSync('the ACL password', { n: 16384 });
const ACL = `version: 1\nusers:\n  - login: alice\n    password: ${HA}\n    role: admin\n`;

let dir: string;
let dataDir: string;
let config: CloudConfig;
let out: string[];
let err: string[];
let io: CliIo & CdkeysIo;

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg keys é-'));
  dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir);
  config = testConfig({ dataDir, aclPath: path.join(dir, 'acl.yaml'), auth: 'password', signup: signupConfig({ publish: true }) });
  fs.writeFileSync(config.aclPath, ACL, { mode: 0o640 });
  out = [];
  err = [];
  io = { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s), clock: fakeClock(), loadConfig: async () => config, loadSecrets: async () => ({ sessionKey: KEY }) };
});
afterEach(() => removeTree(dir));

const text = () => out.join('');
const errText = () => err.join('');
const clear = () => void ((out.length = 0), (err.length = 0));
const store = async () => {
  const r = await readSignup(dataDir);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};
const users = () => createUserStore({ dataDir, clock: io.clock! });
const typed = (password: string): SecretInput => ({ isTTY: false, hidden: async () => password, line: async () => password });
const audited = async () => {
  const audit = createAuditLog({ dataDir, key: KEY, clock: io.clock! });
  await drainHostAudit({ dataDir, audit, clock: io.clock!, log: () => undefined });
  return (await audit.read()).entries.reverse().map((e) => [e.event, e.target, e.result, e.reason?.replace(/^halugraph-cloud at \S+: /, '')]);
};
const damage = () => {
  fs.mkdirSync(path.join(dataDir, 'gateway'), { recursive: true });
  fs.writeFileSync(signupFile(dataDir), '{broken');
};

describe('the arguments of cdkeys', () => {
  it('reads the commands and refuses the rest', () => {
    expect(parseCdkeysArgs(['cdkeys', 'create', '--count', '100', '--note=friends', '--out', '/x'])).toEqual({ cmd: 'create', config: '/etc/halugraph/cloud.yaml', count: 100, note: 'friends', out: '/x', expires: null });
    expect(parseCdkeysArgs(['revoke', 'friends-1', '--key', '3', '--key=3', '--key', '4'])).toMatchObject({ cmd: 'revoke', batch: 'friends-1', keys: [3, 4] });
    expect(parseCdkeysArgs(['list', 'friends-1', '--json', '--config', 'c'])).toEqual({ cmd: 'list', config: 'c', batch: 'friends-1', json: true });
    expect(parseCdkeysArgs(['--help'])).toEqual({ cmd: 'help' });
    const base = ['create', '--count', '1', '--note', 'n', '--out', '/x'];
    for (const bad of [[], ['x'], ['create'], ['create', '--count', '0', '--note', 'n', '--out', 'x'], ['create', '--count', '501', '--note', 'n', '--out', 'x'], ['create', '--count', '1', '--note', ' ', '--out', 'x'], [...base, '--expires', '2026-02-30'], [...base, '--expires'], [...base, '--count', '2'], [...base, '--key', '1'], [...base, 'extra'], ['list', 'a', 'b'], ['list', '--count', '1'], ['revoke'], ['revoke', 'a-1', '--key', 'x'], ['revoke', 'a-1', '--json'], ['list', '--bogus']])
      expect(typeof parseCdkeysArgs(bad), bad.join(' ')).toBe('string');
  });
});

describe.skipIf(LINUX_ONLY)('cdkeys create — cloud mode is Linux-only (spec §13)', () => {
  const create = (outFile: string, ...more: string[]) => runCdkeysCli(['create', '--count', '3', '--note', 'friends', '--out', outFile, ...more], io);

  it('writes the keys to a new private file, stores their hashes and prints no key', async () => {
    const file = path.join(dir, 'keys é.txt');
    expect(await create(file, '--expires', '2027-01-31'), errText()).toBe(0);
    expect(text()).toBe(`3 CD-Keys (batch friends-1) written to ${file}. They are not shown again.\n`);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
    expect(lines[0]).toMatch(/^# hlg\.localhost:4100: 3 CD-Keys, batch friends-1, made \d{4}-\d\d-\d\d\. Each key makes one account\.$/);
    expect(lines[1]).toBe('# Sign up at http://hlg.localhost:4100/_/signup - whoever has a key can use it, so give each person one line.');
    expect(lines[2]).toBe('# The keys can be used through 2027-01-31 (UTC).');
    const d = await store();
    const secret = fs.readFileSync(signupFile(dataDir), 'utf8') + text() + errText() + JSON.stringify(await audited());
    lines.slice(3).forEach((l, i) => {
      expect(l).toMatch(new RegExp(`^00${i + 1}  (?:[A-Z0-9]{5}-){4}[A-Z0-9]{5}$`));
      const shown = l.slice(5);
      const key = normalizeCdKey(shown)!;
      expect(cdKeyProblem(shown)).toBeNull();
      expect(findKey(d, hashCdKey(key))?.key.n).toBe(i + 1);
      expect(secret).not.toContain(shown);
      expect(secret).not.toContain(key);
    });
    expect(lines).toHaveLength(6);
    expect(d.batches[0].expiresAt).toBe('2027-01-31T23:59:59.999Z');
    expect(await audited()).toEqual([['cdkeys-created', 'batch friends-1', 'ok', '3 keys']]);
    clear();
    expect(await create(path.join(dir, 'more.txt'))).toBe(0);
    expect(text()).toContain('batch friends-2');
  });

  it('refuses a file that exists, a link, a past day and a deployment without signup:, and changes nothing', async () => {
    const file = path.join(dir, 'there.txt');
    fs.writeFileSync(file, 'mine');
    fs.symlinkSync(path.join(dir, 'nowhere'), path.join(dir, 'link'));
    expect(await create(file)).toBe(1);
    expect(await create(path.join(dir, 'link'))).toBe(1);
    expect(await create(path.join(dir, 'no folder', 'x'))).toBe(1);
    expect(await create(path.join(dir, 'past'), '--expires', '2020-01-01')).toBe(1);
    config = { ...config, signup: null };
    expect(await create(path.join(dir, 'off'))).toBe(1);
    expect(errText()).toContain('has no signup: block');
    expect(fs.readFileSync(file, 'utf8')).toBe('mine');
    expect(fs.readdirSync(dir).sort()).toEqual(['acl.yaml', 'data', 'link', 'there.txt']);
    expect(fs.existsSync(signupFile(dataDir))).toBe(false);
  });

  it('never leaves working keys without their file: a failure at each step', async () => {
    for (const step of ['locked', 'read', 'changed', 'prev-saved', 'written'] as SignupWriteStep[]) {
      clear();
      const file = path.join(dir, `keys-${step}`);
      const before = (await store()).batches.length;
      io.faults = (s) => {
        if (s === step) throw new Error(`fault at ${step}`);
      };
      const code = await create(file);
      const batches = (await store()).batches;
      if (step === 'written') {
        // the keys are stored: their file stays, and the command says where it is
        expect([code, batches.length]).toEqual([0, before + 1]);
        expect(fs.readFileSync(file, 'utf8')).toContain('001  ');
      } else {
        expect([code, batches.length], step).toEqual([1, before]);
        expect(fs.readFileSync(file, 'utf8'), step).toBe('');
        expect(errText(), step).toContain(`no keys were made; delete ${file}`);
      }
    }
  });

  it('a record that cannot be written, or a damaged file, makes no keys', async () => {
    fs.mkdirSync(path.dirname(hostAuditDir(dataDir)), { recursive: true });
    fs.writeFileSync(hostAuditDir(dataDir), 'a file where the folder should be');
    expect(await create(path.join(dir, 'a'))).toBe(1);
    expect((await store()).batches).toEqual([]);
    fs.unlinkSync(hostAuditDir(dataDir));
    damage();
    clear();
    expect(await create(path.join(dir, 'b'))).toBe(1);
    expect(errText()).toContain('signup.json');
    expect([fs.readFileSync(path.join(dir, 'a'), 'utf8'), fs.readFileSync(path.join(dir, 'b'), 'utf8')]).toEqual(['', '']);
  });

  it('as root: the file is made before the drop, the accounts file is opened after it', async () => {
    await seedKeys(dataDir, 1);
    const file = path.join(dir, 'k.txt');
    const seen: string[] = [];
    const priv = fakePrivileges(0, () => void seen.push('drop'));
    const real = fsp.open;
    const open = vi.spyOn(fsp, 'open').mockImplementation(((p: string, ...a: never[]) => {
      if (String(p) === file) seen.push('out');
      if (String(p) === signupFile(dataDir)) seen.push('signup');
      return real(p, ...a);
    }) as never);
    try {
      expect(await runCdkeysCli(['create', '--count', '1', '--note', 'friends', '--out', file], { ...io, privileges: priv }), errText()).toBe(0);
    } finally {
      open.mockRestore();
    }
    expect(seen.slice(0, 2)).toEqual(['out', 'drop']);
    expect(seen.slice(2).every((s) => s === 'signup')).toBe(true);
  });
});

describe.skipIf(LINUX_ONLY)('cdkeys list and revoke — cloud mode is Linux-only (spec §13)', () => {
  it('lists batches, one batch’s keys, and as JSON what doctor and acl passwd read — never a key or a hash', async () => {
    const keys = await seedKeys(dataDir, 3);
    await seedAccount(dataDir, 'bob');
    await edit(dataDir, (d) => void (d.batches[0].keys[0].used = { login: 'bob', at: T0 }));
    await users().upsertPasswordLogin('bob');
    expect(await runCdkeysCli(['list'], io)).toBe(0);
    expect(text()).toBe('friends-1 (friends): 3 keys, made 2026-12-01: 2 unused, 1 used, 0 revoked, 0 expired\n');
    expect(await runCdkeysCli(['list', 'friends-1'], io)).toBe(0);
    expect(text()).toMatch(/\n1\s+used\s+bob\s+2026-12-01T10:00:00\.000Z\n2\s+unused\n3\s+unused\n$/);
    const shown = text();
    clear();
    expect(await runCdkeysCli(['list', '--json'], io)).toBe(0);
    const json = JSON.parse(text());
    expect(json).toMatchObject({ open: true, accounts: [{ login: 'bob', state: 'active', profile: true }], deleted: [], capacity: { allocatedBytes: 5 * 1024 ** 3, budgetBytes: 600 * 1024 ** 3, unusedKeys: 2 } });
    expect(json.batches[0].keys[0]).toEqual({ n: 1, state: 'used', login: 'bob', usedAt: T0 });
    for (const s of [shown, text()]) {
      for (const k of keys) expect(s).not.toContain(k);
      expect(s).not.toMatch(/scrypt|[0-9a-f]{64}/);
    }
    clear();
    expect(await runCdkeysCli(['list', 'nope-1'], io)).toBe(1);
    expect(errText()).toContain('no batch nope-1');
  });

  it('a damaged file: an error for people, `problem` for programs', async () => {
    damage();
    expect(await runCdkeysCli(['list'], io)).toBe(1);
    expect(errText()).toContain('signup.json: not valid JSON');
    clear();
    expect(await runCdkeysCli(['list', '--json'], io)).toBe(0);
    expect(JSON.parse(text())).toMatchObject({ problem: expect.stringContaining('signup.json'), batches: [], accounts: [] });
  });

  it('revoke ends unused keys (all, or by number), says what it does not touch, and is audited', async () => {
    await seedKeys(dataDir, 4);
    await edit(dataDir, (d) => void (d.batches[0].keys[3].used = { login: 'bob', at: T0 }));
    expect(await runCdkeysCli(['revoke', 'friends-1', '--key', '9'], io)).toBe(1);
    expect(errText()).toContain('friends-1 has no key #9; nothing was revoked');
    expect(await runCdkeysCli(['revoke', 'friends-1', '--key', '2'], io)).toBe(0);
    expect(text()).toContain('revoked 1 unused key of friends-1');
    clear();
    expect(await runCdkeysCli(['revoke', 'friends-1'], io)).toBe(0);
    expect(text()).toMatch(/revoked 2 unused keys of friends-1.*\n1 key had been used: that account is not touched/);
    expect(await runCdkeysCli(['revoke', 'nope-1'], io)).toBe(1);
    expect(await audited()).toEqual(expect.arrayContaining([['cdkeys-revoked', 'batch friends-1 #2', 'ok', '1 key'], ['cdkeys-revoked', 'batch friends-1', 'ok', '2 keys']]));
  });

  it('revoke goes on without an audit record, with a warning', async () => {
    await seedKeys(dataDir, 1);
    fs.writeFileSync(hostAuditDir(dataDir), 'x');
    expect(await runCdkeysCli(['revoke', 'friends-1'], io)).toBe(0);
    expect(errText()).toContain('not recorded in the audit log');
    expect((await store()).batches[0].keys[0].revokedAt).toBeDefined();
  });
});

describe.skipIf(LINUX_ONLY)('users … for accounts made with a CD-Key — cloud mode is Linux-only (spec §13)', () => {
  const wsd = (retire: () => Promise<string>) => async () => ({ retire, close: () => undefined }) as unknown as WsdApi;
  const signedIn = async (login = 'bob') => {
    await seedAccount(dataDir, login);
    return ((await users().upsertPasswordLogin(login)) as { profile: { id: number } }).profile.id;
  };

  it('list: standing from the merged view, and those who never signed in', async () => {
    await signedIn('bob');
    await signedIn('eve');
    await seedAccount(dataDir, 'new');
    await edit(dataDir, (d) => void blockAccount(d, 'eve', T0));
    expect(await runUsersCli(['list'], io)).toBe(0);
    expect(text()).toMatch(/bob .*\buser\b/);
    expect(text()).toMatch(/eve .*\bblocked\b/);
    expect(text()).toMatch(/new .*signed up, never signed in/);
    clear();
    expect(await runUsersCli(['list', '--json'], io)).toBe(0);
    expect(JSON.parse(text())).toMatchObject({ acl: 'valid', neverSignedIn: ['new'] });
    damage();
    clear();
    expect(await runUsersCli(['list'], io)).toBe(0);
    expect(text()).toContain('the accounts made with a CD-Key cannot be used');
  });

  it('revoke stores the block before the marker, also without a profile and with --id', async () => {
    const id = await signedIn('bob');
    await seedAccount(dataDir, 'new');
    expect(await runUsersCli(['revoke', 'bob'], io), errText()).toBe(0);
    expect(text()).toContain('Only halugraph-cloud users passwd bob lets them in again.');
    expect(findAccount(await store(), 'bob')?.blockedAt).toBeDefined();
    expect(await readRevocation(dataDir, id)).not.toBeNull();
    expect(await runUsersCli(['revoke', 'NEW'], io)).toBe(0);
    expect(findAccount(await store(), 'new')?.blockedAt).toBeDefined();
    const eve = await signedIn('eve');
    expect(await runUsersCli(['revoke', '--id', String(eve)], io)).toBe(0);
    expect(findAccount(await store(), 'eve')?.blockedAt).toBeDefined();
    expect((await audited()).filter((e) => e[0] === 'account-blocked').map((e) => e[1]).sort()).toEqual(['login bob', 'login eve', 'login new']);
    clear();
    expect(await runUsersCli(['revoke', 'nobody'], io)).toBe(1);
  });

  it('revoke says what counts when acl.yaml has a password for the login too', async () => {
    const id = await signedIn('bob');
    await seedAccount(dataDir, 'new');
    fs.writeFileSync(config.aclPath, `${ACL}  - login: bob\n    password: ${HA}\n  - login: new\n    password: ${HA}\n`, { mode: 0o640 });
    for (const args of [['bob'], ['--id', String(id)]]) {
      clear();
      expect(await runUsersCli(['revoke', ...args], io), errText()).toBe(0);
      expect(text()).not.toContain('Only halugraph-cloud users passwd');
      expect(text()).toContain(`${config.aclPath} has a password for bob, and it is the one that counts: new sign-ins stay refused only until that entry changes. Remove it`);
      expect(text()).toContain('The account made with a CD-Key is blocked too');
    }
    // no profile, so no marker: the entry still lets them in, and the command does not say otherwise
    clear();
    expect(await runUsersCli(['revoke', 'new'], io)).toBe(1);
    expect(findAccount(await store(), 'new')?.blockedAt).toBeDefined();
    expect(errText()).toContain('new can still sign in');
    // it works while acl.yaml is invalid, and says what it cannot tell
    fs.writeFileSync(config.aclPath, 'version: 1\nusers: [oops\n', { mode: 0o640 });
    clear();
    expect(await runUsersCli(['revoke', 'bob'], io), errText()).toBe(0);
    expect(text()).toContain('is not valid now');
  });

  it('revoke with a damaged file still leaves the marker, and says to run it again', async () => {
    const id = await signedIn('bob');
    damage();
    expect(await runUsersCli(['revoke', 'bob'], io)).toBe(1);
    expect(await readRevocation(dataDir, id)).not.toBeNull();
    expect(errText()).toContain('could not be stored');
    expect(errText()).toContain('users revoke bob again after the repair');
  });

  it('passwd sets the password, lifts a block and removes the marker; the old password is gone', async () => {
    const id = await signedIn('bob');
    await runUsersCli(['revoke', 'bob'], io);
    clear();
    expect(await runUsersCli(['passwd', 'bob'], { ...io, secrets: typed('a new password') }), errText()).toBe(0);
    expect(text()).toBe('set the password of bob. Their sessions end within 15 s.\nbob may sign in again.\n');
    const a = findAccount(await store(), 'bob')!;
    expect(verifyPasswordSync(a.password, 'a new password')).toBe(true);
    expect(a.blockedAt).toBeUndefined();
    expect(await readRevocation(dataDir, id)).toBeNull();
    expect(text() + errText() + JSON.stringify(await audited())).not.toContain('a new password');
  });

  it('passwd that fails after a revoke whose block could not be stored leaves the person locked out', async () => {
    const id = await signedIn('bob');
    const good = fs.readFileSync(signupFile(dataDir));
    damage();
    expect(await runUsersCli(['revoke', 'bob'], io)).toBe(1);
    fs.writeFileSync(signupFile(dataDir), good);
    for (const failing of [1, 2]) {
      clear();
      let writes = 0;
      const signupFaults = (s: SignupWriteStep) => {
        if (s === 'changed' && ++writes === failing) throw new Error('ENOSPC: no space left on device');
      };
      expect(await runUsersCli(['passwd', 'bob'], { ...io, secrets: typed('a new password'), signupFaults })).toBe(1);
      expect(errText()).toContain('ENOSPC');
      const a = findAccount(await store(), 'bob')!;
      expect(verifyPasswordSync(a.password, PW)).toBe(true);
      expect(a.blockedAt !== undefined || (await readRevocation(dataDir, id)) !== null, `write ${failing}`).toBe(true);
    }
    expect(errText()).toContain('bob stays blocked');
    clear();
    expect(await runUsersCli(['passwd', 'bob'], { ...io, secrets: typed('a new password') }), errText()).toBe(0);
    expect(text()).toContain('bob may sign in again.');
    expect(findAccount(await store(), 'bob')!.blockedAt).toBeUndefined();
  });

  it('passwd refuses who did not sign up, a deleted login, one with a password in acl.yaml, and a damaged file — before it asks', async () => {
    const never = { ...io, secrets: { get isTTY(): boolean { throw new Error('asked'); } } as never };
    await seedAccount(dataDir, 'gone');
    await seedAccount(dataDir, 'alice');
    await runUsersCli(['delete', 'gone', '--yes'], io);
    for (const [login, why] of [['nobody', 'did not sign up'], ['gone', 'was deleted'], ['alice', 'acl passwd alice']]) {
      clear();
      expect(await runUsersCli(['passwd', login], never), login).toBe(1);
      expect(errText(), login).toContain(why);
    }
    damage();
    clear();
    expect(await runUsersCli(['passwd', 'bob'], never)).toBe(1);
    expect(errText()).toContain('signup.json');
  });

  it('delete needs --yes, keeps the login and the quota of the moment', async () => {
    await signedIn('bob');
    fs.writeFileSync(config.aclPath, `${ACL}  - login: bob\n    quota_gb: 20\n`, { mode: 0o640 });
    expect(await runUsersCli(['delete', 'bob'], io)).toBe(1);
    expect(errText()).toContain('--yes');
    expect(findAccount(await store(), 'bob')).not.toBeNull();
    expect(await runUsersCli(['delete', 'bob', '--yes'], io), errText()).toBe(0);
    expect(findDeleted(await store(), 'bob')).toMatchObject({ login: 'bob', quotaGb: 20 });
    expect(text()).toContain('still has an entry for bob');
    expect(await runUsersCli(['delete', 'bob', '--yes'], io)).toBe(1);
    expect(await runUsersCli(['delete', 'alice', '--yes'], io)).toBe(1);
  });

  it('delete keeps the quota in force: that of an entry with a password, never less than the account’s own', async () => {
    for (const login of ['bob', 'eve', 'dan']) await signedIn(login);
    fs.writeFileSync(config.aclPath, `${ACL}  - login: bob\n    password: ${HA}\n  - login: eve\n    password: ${HA}\n    quota_gb: 20\n  - login: dan\n    password: ${HA}\n    quota_gb: 2\n`, { mode: 0o640 });
    for (const login of ['bob', 'eve', 'dan']) expect(await runUsersCli(['delete', login, '--yes'], io), errText()).toBe(0);
    expect((await store()).deleted.map((d) => [d.login, d.quotaGb])).toEqual([['bob', 50], ['eve', 20], ['dan', 5]]);
  });

  it('retire again after the person was let in once more: the new time counts', async () => {
    await signedIn('bob');
    config = { ...config, backend: 'docker' };
    io.wsd = wsd(async () => '/store/retired/1.img') as never;
    await runUsersCli(['delete', 'bob', '--yes'], io);
    await runUsersCli(['retire', 'bob'], io);
    const first = findDeleted(await store(), 'bob')!.retiredAt!;
    (io.clock as ReturnType<typeof fakeClock>).advance(60_000);
    expect(await runUsersCli(['retire', 'bob'], io), errText()).toBe(0);
    expect(Date.parse(findDeleted(await store(), 'bob')!.retiredAt!)).toBe(Date.parse(first) + 60_000);
  });

  it('retire refuses a user who can still sign in; after a delete it frees the place, also when there is no image', async () => {
    await signedIn('bob');
    config = { ...config, backend: 'docker' };
    let calls = 0;
    io.wsd = wsd(async () => (calls++, '/store/retired/1.img')) as never;
    expect(await runUsersCli(['retire', 'bob'], io)).toBe(1);
    expect(errText()).toContain('may still sign in');
    expect(calls).toBe(0);
    await runUsersCli(['delete', 'bob', '--yes'], io);
    expect(await runUsersCli(['retire', 'bob'], io), errText()).toBe(0);
    expect(calls).toBe(1);
    expect(findDeleted(await store(), 'bob')?.retiredAt).toBeDefined();
    // an account whose workspace never started
    await signedIn('eve');
    await runUsersCli(['revoke', 'eve'], io);
    io.wsd = wsd(async () => Promise.reject(new WsdError('not-found', 'workspace 2 has no volume'))) as never;
    clear();
    expect(await runUsersCli(['retire', 'eve'], io), errText()).toBe(0);
    expect(text()).toContain('has no image to retire');
    expect(findAccount(await store(), 'eve')?.retiredAt).toBeDefined();
    // one that never signed in: refused while active, no wsd needed after the delete
    await seedAccount(dataDir, 'new');
    expect(await runUsersCli(['retire', 'new'], io)).toBe(1);
    await runUsersCli(['delete', 'new', '--yes'], io);
    expect(await runUsersCli(['retire', 'new'], io)).toBe(0);
    expect(findDeleted(await store(), 'new')?.retiredAt).toBeDefined();
  });

  it('retire refuses while the accounts cannot be read; a wsd not-found is no success for a user of acl.yaml', async () => {
    await signedIn('bob');
    config = { ...config, backend: 'docker' };
    let calls = 0;
    io.wsd = wsd(async () => (calls++, Promise.reject(new WsdError('not-found', 'no volume')))) as never;
    const good = fs.readFileSync(signupFile(dataDir));
    damage();
    expect(await runUsersCli(['retire', 'bob'], io)).toBe(1);
    expect(calls).toBe(0);
    fs.writeFileSync(signupFile(dataDir), good);
    await users().upsertPasswordLogin('removed');
    expect(await runUsersCli(['retire', 'removed'], io)).toBe(1);
    expect(calls).toBe(1);
  });
});

describe.skipIf(LINUX_ONLY)('acl passwd with signup: — cloud mode is Linux-only (spec §13)', () => {
  const facts = (over: Partial<SignupFacts> = {}): SignupFactsResult => ({ ok: true, facts: { open: true, batches: [], accounts: [], deleted: [], capacity: { allocatedBytes: 0, budgetBytes: 1, unusedKeys: 0 }, ...over } });
  const passwd = (f: SignupFactsResult, ...args: string[]) => runAclCli(['passwd', ...args], { ...io, secrets: typed('some long password'), signupFacts: async () => f });
  const installed = () => fs.readFileSync(config.aclPath, 'utf8');

  it('refuses a login that signed up, and names the right command', async () => {
    expect(await passwd(facts({ accounts: [{ login: 'bob', state: 'active', profile: true }] }), 'bob')).toBe(1);
    expect(errText()).toContain('bob signed up with a CD-Key; set a new password with: halugraph-cloud users passwd bob');
    expect(installed()).toBe(ACL);
    // with a password in acl.yaml that one counts
    expect(await passwd(facts({ accounts: [{ login: 'alice', state: 'active', profile: true }] }), 'alice'), errText()).toBe(0);
  });

  it('cannot tell: refuses', async () => {
    expect(await passwd({ ok: false, error: 'the child failed' }, 'carol')).toBe(1);
    expect(await passwd(facts({ problem: 'signup.json: damaged' }), 'carol')).toBe(1);
    expect(errText()).toMatch(/the child failed[\s\S]*signup\.json: damaged/);
    expect(installed()).toBe(ACL);
  });

  it('a new entry gets signup.quota_gb and says so; an existing one is not touched; a draft is not checked', async () => {
    expect(await passwd(facts({ deleted: ['carol'] }), 'carol'), errText()).toBe(0);
    const r = parseAcl(installed(), config.limitsMax, 'password');
    expect(r.ok && r.acl.users.find((u) => u.login === 'carol')?.overrides).toEqual({ quotaGb: 5 });
    expect(text()).toContain('quota_gb: 5');
    expect(text()).toContain('an account carol was deleted earlier');
    clear();
    expect(await passwd(facts(), 'alice')).toBe(0);
    expect(text()).not.toContain('quota_gb');
    const draft = path.join(dir, 'draft.yaml');
    expect(await passwd({ ok: false, error: 'not asked' }, 'dave', '--file', draft)).toBe(0);
    expect(text()).toContain('note: not checked against the accounts made with a CD-Key.');
    config = { ...config, signup: null };
    expect(await passwd({ ok: false, error: 'not asked' }, 'erin')).toBe(0);
    expect(installed()).toMatch(/- login: erin\n\s+password: scrypt\S+\n?$/);
  });

  it('stays root and never opens a file of the gateway: a planted link is not followed', async () => {
    fs.mkdirSync(path.join(dir, 'planted'));
    fs.writeFileSync(path.join(dir, 'planted', 'signup.json'), 'SECRET');
    fs.symlinkSync(path.join(dir, 'planted'), path.join(dataDir, 'gateway'));
    const opened: string[] = [];
    const spies = (['open', 'readFile', 'stat', 'lstat', 'readdir'] as const).map((m) => {
      const real = (fsp as any)[m];
      return vi.spyOn(fsp, m).mockImplementation(((p: unknown, ...a: unknown[]) => (opened.push(String(p)), real(p, ...a))) as never);
    });
    try {
      expect(await passwd(facts(), 'carol'), errText()).toBe(0);
    } finally {
      for (const s of spies) s.mockRestore();
    }
    expect(opened.filter((p) => p.startsWith(path.join(dataDir, 'gateway')) || p.includes('planted'))).toEqual([]);
  });
});

describe.skipIf(LINUX_ONLY)('readAccess and signupFacts — cloud mode is Linux-only (spec §13)', () => {
  it('decides with the merged view, and says when it cannot tell', async () => {
    await seedAccount(dataDir, 'bob');
    const file = await readAclFile(config.aclPath, true, 'password');
    const id = (n: number, login: string) => ({ id: 2 ** 48 + n, login });
    const { PASSWORD_ID_BASE } = await import('./passwords');
    const who = (login: string) => ({ ...id(1, login), id: PASSWORD_ID_BASE + 1 });
    expect((await readAccess(config, file)).decide(who('bob'))).toMatchObject({ allowed: true, role: 'user' });
    expect((await readAccess(config, file)).decide(who('nobody'))).toMatchObject({ allowed: false });
    expect((await readAccess({ ...config, signup: null }, file)).decide(who('bob'))).toMatchObject({ allowed: false });
    damage();
    const bad = await readAccess(config, file);
    expect(bad.decide(who('bob'))).toBeNull();
    expect(bad.decide(who('alice'))).toMatchObject({ allowed: true, role: 'admin' });
    expect((await readAccess(config, { ok: false, error: 'bad file' } as never)).decide(who('alice'))).toBeNull();
  });

  it('the real child answers the facts without a key or a hash', async () => {
    await seedAccount(dataDir, 'bob');
    await seedKeys(dataDir, 2);
    const yaml = path.join(dir, 'my cloud.yaml');
    fs.writeFileSync(yaml, `public_url: http://hlg.localhost:4100\npreview_domain: hlgpv.localhost\npreview_port: 4100\nlisten: 127.0.0.1:0\ninsecure_dev: true\nbackend: process\nauth: password\ndata_dir: ${JSON.stringify(dataDir)}\nacl: ${JSON.stringify(config.aclPath)}\nsignup: {}\n`);
    const r = await signupFacts(yaml, { timeoutMs: 60_000 });
    expect(r).toMatchObject({ ok: true, facts: { open: true, accounts: [{ login: 'bob', state: 'active', profile: false }], capacity: { unusedKeys: 2 } } });
  }, 90_000);

  it('a child that fails, hangs, floods or answers something else is an error', async () => {
    const run = (code: string, timeoutMs = 20_000) => {
      const file = path.join(dir, `child-${Math.abs(code.length)}.mjs`);
      fs.writeFileSync(file, code);
      return signupFacts('x', { timeoutMs, command: () => ({ ...cloudCommand([]), args: [file], env: {} }) });
    };
    expect(await run('process.stderr.write("no such\\nfile"); process.exit(1)')).toEqual({ ok: false, error: 'halugraph-cloud cdkeys list failed (exit 1): no such file' });
    expect(await run('setInterval(() => {}, 1000)', 300)).toEqual({ ok: false, error: 'halugraph-cloud cdkeys list did not answer in time' });
    expect(await run('const b = "x".repeat(1 << 20); for (let i = 0; i < 10; i++) process.stdout.write(b)')).toMatchObject({ ok: false, error: expect.stringContaining('8 MiB') });
    expect(await run('console.log("{}")')).toMatchObject({ ok: false, error: expect.stringContaining('not what it should be') });
  });

  it('checks the shape and every login', () => {
    const good = { open: true, batches: [], accounts: [{ login: 'bob', state: 'active', profile: true }], deleted: ['gone'], capacity: { allocatedBytes: 1, budgetBytes: 2, unusedKeys: 3 } };
    expect(parseSignupFacts(JSON.stringify(good))).toEqual(good);
    for (const bad of [{ ...good, accounts: [{ login: 'a\u001b[2J', state: 'active', profile: true }] }, { ...good, deleted: ['Not A Login'] }, { ...good, capacity: {} }, { ...good, open: 'yes' }, { ...good, batches: [{ id: '../x' }] }, { ...good, problem: 1 }]) expect(parseSignupFacts(JSON.stringify(bad))).toBeNull();
    expect(parseSignupFacts('nope')).toBeNull();
  });
});
