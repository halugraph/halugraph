import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseAcl } from './acl';
import { setAclPassword, writeAclKeeping } from './aclPasswd';
import { hashPasswordSync } from './passwords';
import { testConfig } from './testConfig';

const MAX = testConfig().limitsMax;
const H1 = hashPasswordSync('alice-demo', { n: 16384 });
const H2 = hashPasswordSync('new-password', { n: 16384 });
const FILE = `# /etc/halugraph/acl.yaml — root:halugraph 0640 (auth: password)
version: 1
users:
  # the admin
  - login: alice
    password: ${H1}   # set by acl passwd
    role: admin
  - login: Bob
    quota_gb: 20      # bob's own quota
`;

const ok = (r: ReturnType<typeof setAclPassword>) => {
  if (!r.ok) throw new Error(r.error);
  return r;
};

describe('setAclPassword: one user’s hash in a password ACL, keeping the rest of the file (spec §13.3)', () => {
  it('sets the password of an existing user and keeps every comment, the order and the other users', () => {
    const r = ok(setAclPassword(FILE, { login: 'alice', hash: H2, limitsMax: MAX }));
    expect(r.added).toBe(false);
    expect(r.text).toBe(FILE.replace(H1, H2));
    const parsed = parseAcl(r.text, MAX, 'password');
    expect(parsed.ok && parsed.acl.users[0]).toEqual({ login: 'alice', password: H2, role: 'admin', overrides: {} });
  });

  it('matches the login ignoring case and keeps the file’s spelling; an entry without a password gets one', () => {
    const r = ok(setAclPassword(FILE, { login: 'bob', hash: H2, limitsMax: MAX }));
    const parsed = parseAcl(r.text, MAX, 'password');
    expect(parsed.ok && parsed.acl.users[1]).toEqual({ login: 'Bob', password: H2, role: 'user', overrides: { quotaGb: 20 } });
    expect(r.text).toContain("# bob's own quota");
    expect(r.text).toContain('# the admin');
  });

  it('adds a new user at the end (lower-case login), with --role admin when asked', () => {
    const r = ok(setAclPassword(FILE, { login: 'Carol', hash: H2, role: 'admin', limitsMax: MAX }));
    expect(r.added).toBe(true);
    expect(r.text.startsWith(FILE)).toBe(true);
    const parsed = parseAcl(r.text, MAX, 'password');
    expect(parsed.ok && parsed.acl.users.map((u) => [u.login, u.role, u.password === H2])).toEqual([
      ['alice', 'admin', false],
      ['Bob', 'user', false],
      ['carol', 'admin', true],
    ]);
  });

  it('(spec §13.3 Sign-up with a CD-Key) quotaGb is written into a new entry only, also into a file without users or in flow style', () => {
    for (const file of [FILE, 'version: 1\nusers: []\n', `version: 1\nusers: [{ login: alice, password: ${H1} }]\n`]) {
      const r = ok(setAclPassword(file, { login: 'carol', hash: H2, quotaGb: 5, limitsMax: MAX }));
      const parsed = parseAcl(r.text, MAX, 'password');
      expect(parsed.ok && parsed.acl.users.at(-1), file).toEqual({ login: 'carol', password: H2, role: 'user', overrides: { quotaGb: 5 } });
    }
    expect(ok(setAclPassword(FILE, { login: 'alice', hash: H2, quotaGb: 5, limitsMax: MAX })).text).toBe(FILE.replace(H1, H2));
  });

  it('--role sets the role of an existing user too (admin or user)', () => {
    const r = ok(setAclPassword(FILE, { login: 'bob', hash: H2, role: 'admin', limitsMax: MAX }));
    expect(parseAcl(r.text, MAX, 'password')).toMatchObject({ ok: true, acl: { users: [{}, { login: 'Bob', role: 'admin' }] } });
    const back = ok(setAclPassword(r.text, { login: 'alice', hash: H2, role: 'user', limitsMax: MAX }));
    expect(parseAcl(back.text, MAX, 'password')).toMatchObject({ ok: true, acl: { users: [{ login: 'alice', role: 'user' }, { login: 'Bob', role: 'admin' }] } });
  });

  it('starts an empty file, or an empty list, as a block list (comments kept)', () => {
    // `users:` with nothing is no list (the gateway refuses it too): never edited
    expect(setAclPassword('version: 1\nusers:\n', { login: 'dave', hash: H2, limitsMax: MAX })).toMatchObject({ ok: false, error: expect.stringMatching(/users must be a list/) });
    for (const start of ['version: 1\nusers: []\n', 'version: 1\nusers: [ ]   # nobody yet\n', '', '# only a comment\n']) {
      const r = ok(setAclPassword(start, { login: 'dave', hash: H2, limitsMax: MAX }));
      expect(r.text, JSON.stringify(start)).toMatch(/users:\n {2}- login: dave\n {4}password: scrypt\$/);
      expect(parseAcl(r.text, MAX, 'password')).toMatchObject({ ok: true, acl: { users: [{ login: 'dave', password: H2 }] } });
      if (start.includes('#')) expect(r.text).toMatch(/# (nobody yet|only a comment)/);
    }
    // a flow list with users is written out again as a block list
    const flow = ok(setAclPassword(`version: 1\nusers: [{login: alice, password: ${H1}}]\n`, { login: 'erin', hash: H2, limitsMax: MAX }));
    expect(parseAcl(flow.text, MAX, 'password')).toMatchObject({ ok: true, acl: { users: [{ login: 'alice', password: H1 }, { login: 'erin', password: H2 }] } });
    const flowEntry = ok(setAclPassword(`version: 1\nusers:\n  - {login: alice, password: ${H1}}\n`, { login: 'alice', hash: H2, limitsMax: MAX }));
    expect(parseAcl(flowEntry.text, MAX, 'password')).toMatchObject({ ok: true, acl: { users: [{ login: 'alice', password: H2 }] } });
    // a login YAML would read as a number is quoted
    const num = ok(setAclPassword('version: 1\nusers: []\n', { login: '123', hash: H2, limitsMax: MAX }));
    expect(num.text).toContain('- login: "123"');
  });

  it('never edits a file that is invalid now — or a GitHub ACL — and names the problem with line:column', () => {
    const gh = setAclPassword('version: 1\nusers:\n  - github: skmp\n    id: 1\n', { login: 'alice', hash: H2, limitsMax: MAX });
    expect(gh).toMatchObject({ ok: false, error: expect.stringMatching(/^3:5: github: is for auth: github/) });
    expect(setAclPassword('version: 1\nusers:\n  - login: a\n    quota_gb: 999\n', { login: 'alice', hash: H2, limitsMax: MAX })).toMatchObject({ ok: false, error: expect.stringMatching(/^4:15: quota_gb/) });
    expect(setAclPassword('version: [\n', { login: 'alice', hash: H2, limitsMax: MAX }).ok).toBe(false);
  });

  it('refuses a login that is not a login, and a hash that is not a hash', () => {
    for (const login of ['', 'a b', '../x', '_x', 'x'.repeat(40)]) expect(setAclPassword(FILE, { login, hash: H2, limitsMax: MAX }), login).toMatchObject({ ok: false, error: expect.stringMatching(/not a valid login/) });
    expect(setAclPassword(FILE, { login: 'alice', hash: 'plain text', limitsMax: MAX })).toMatchObject({ ok: false });
  });
});

const POSIX = process.platform !== 'win32';

describe.skipIf(!POSIX)('writeAclKeeping: atomic, keeps mode and owner — cloud mode is Linux-only (spec §13)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg acl passwd-'));
  });
  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('replaces the file atomically (a new inode, no temp file left) with the old mode and owner', async () => {
    const file = path.join(dir, 'acl file.yaml');
    fs.writeFileSync(file, FILE, { mode: 0o640 });
    fs.chmodSync(file, 0o640);
    const before = fs.statSync(file);
    const r = await writeAclKeeping(file, FILE.replace(H1, H2), { expectKey: null });
    expect(r).toEqual({ created: false });
    const after = fs.statSync(file);
    expect(fs.readFileSync(file, 'utf8')).toBe(FILE.replace(H1, H2));
    expect(after.mode & 0o7777).toBe(0o640);
    expect([after.uid, after.gid]).toEqual([before.uid, before.gid]);
    expect(after.ino).not.toBe(before.ino);
    expect(fs.readdirSync(dir)).toEqual(['acl file.yaml']);
  });

  it('tightens a mode wider than 0640 (a password file readable by others) and says so; a narrower one is kept — the owner always', async () => {
    const file = path.join(dir, 'acl.yaml');
    for (const [from, to] of [
      [0o644, 0o640],
      [0o666, 0o640],
      [0o755, 0o640],
      [0o604, 0o600],
      [0o600, 0o600],
      [0o640, 0o640],
      [0o400, 0o400],
    ]) {
      fs.writeFileSync(file, FILE);
      fs.chmodSync(file, from);
      const before = fs.statSync(file);
      const r = await writeAclKeeping(file, FILE.replace(H1, H2), { expectKey: null });
      expect(r, from.toString(8)).toEqual(from === to ? { created: false } : { created: false, modeFixed: { from, to } });
      const after = fs.statSync(file);
      expect(after.mode & 0o7777, from.toString(8)).toBe(to);
      expect([after.uid, after.gid]).toEqual([before.uid, before.gid]);
      fs.chmodSync(file, 0o600);
    }
  });

  it('a missing file is created 0640', async () => {
    const file = path.join(dir, 'acl.yaml');
    expect(await writeAclKeeping(file, 'version: 1\nusers: []\n', { expectKey: null })).toEqual({ created: true });
    expect(fs.statSync(file).mode & 0o7777).toBe(0o640);
  });

  it('refuses a symbolic link, a folder, and a file that changed while it was being edited', async () => {
    const real = path.join(dir, 'real.yaml');
    fs.writeFileSync(real, FILE, { mode: 0o640 });
    const link = path.join(dir, 'link.yaml');
    fs.symlinkSync(real, link);
    await expect(writeAclKeeping(link, 'x', { expectKey: null })).rejects.toThrow(/symbolic link/);
    expect(fs.readFileSync(real, 'utf8')).toBe(FILE);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    await expect(writeAclKeeping(dir, 'x', { expectKey: null })).rejects.toThrow(/not a regular file/);
    // the caller read the file with key K; someone else wrote it since
    const { aclFileKey } = await import('./aclPasswd');
    const k = await aclFileKey(real);
    fs.writeFileSync(real, FILE + '# edited\n');
    await expect(writeAclKeeping(real, 'version: 1\nusers: []\n', { expectKey: k })).rejects.toThrow(/changed while/);
    expect(fs.readFileSync(real, 'utf8')).toBe(FILE + '# edited\n');
  });
});
