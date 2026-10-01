import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeRng } from '../../shared/testHelpers';
import type { AclLoad } from '../contracts';
import { parseWsdRequest } from '../wsd/protocol';
import { ACL_LIMIT_MIN, createAclSource, decideAcl, effectiveLimits, parseAcl } from './acl';
import { testConfig } from './testConfig';
import { manualTimers } from './testTimers';

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const config = testConfig();
const MAX = config.limitsMax;

const SPEC_EXAMPLE = `# /etc/halugraph/acl.yaml — root:halugraph 0640
version: 1
users:
  - github: skmp
    id: 1234567          # numeric GitHub id; required for admins, recommended for everyone
    role: admin          # admin | user (default user)
  - github: some-artist
    quota_gb: 100        # overrides of cloud.yaml \`limits\`, within \`limits_max\`
    memory_gb: 8
`;

function bad(text: string) {
  const r = parseAcl(text, MAX);
  if (r.ok) throw new Error(`expected invalid: ${text}`);
  return r;
}

describe('parseAcl: the strict schema (spec §13.3)', () => {
  it('parses the example of the spec', () => {
    const r = parseAcl(SPEC_EXAMPLE, MAX);
    expect(r).toEqual({
      ok: true,
      acl: {
        version: 1,
        users: [
          { github: 'skmp', id: 1234567, role: 'admin', overrides: {} },
          { github: 'some-artist', role: 'user', overrides: { quotaGb: 100, memoryGb: 8 } },
        ],
      },
    });
  });

  it('maps every overridable limit', () => {
    const r = parseAcl(
      'version: 1\nusers:\n  - github: a\n    quota_gb: 200\n    cpus: 0.5\n    memory_gb: 1.5\n    pids: 8192\n    max_projects: 1\n    max_running_projects: 8\n',
      MAX,
    );
    expect(r.ok && r.acl.users[0].overrides).toEqual({ quotaGb: 200, cpus: 0.5, memoryGb: 1.5, pids: 8192, maxProjects: 1, maxRunningProjects: 8 });
  });

  it('accepts an empty user list and a byte order mark', () => {
    expect(parseAcl('version: 1\nusers: []\n', MAX)).toEqual({ ok: true, acl: { version: 1, users: [] } });
    expect(parseAcl('﻿version: 1\nusers: []\n', MAX).ok).toBe(true);
  });

  it('names line and column of an unknown key', () => {
    const r = bad('version: 1\nusers:\n  - github: a\n    quota: 5\n');
    expect([r.line, r.column]).toEqual([4, 5]);
    expect(r.error).toMatch(/^4:5: unknown key "quota"/);
    expect(r.error).toContain('quota_gb');
    expect(bad('version: 1\nusers: []\nadmins: []\n').error).toMatch(/^3:1: unknown key "admins"/);
  });

  it('refuses duplicate keys with their position', () => {
    expect(bad('version: 1\nusers:\n  - github: a\n    github: b\n').error).toMatch(/^4:5: .*unique/i);
    expect(bad('version: 1\nversion: 1\nusers: []\n').error).toMatch(/^2:1:/);
  });

  it('refuses the same user twice, by login ignoring case or by id', () => {
    expect(bad('version: 1\nusers:\n  - github: skmp\n  - github: SKMP\n').error).toMatch(/^4:5: .*"SKMP".*twice/);
    expect(bad('version: 1\nusers:\n  - github: a\n    id: 7\n  - github: b\n    id: 7\n').error).toMatch(/^5:5: .*id 7.*twice/);
  });

  it('refuses an admin without id and an unknown role', () => {
    expect(bad('version: 1\nusers:\n  - github: a\n    role: admin\n').error).toMatch(/^3:5: .*admin.*needs an id/);
    expect(bad('version: 1\nusers:\n  - github: a\n    role: root\n').error).toMatch(/^4:11: role must be admin or user/);
  });

  it('refuses limits outside limits_max — never clamped', () => {
    expect(bad('version: 1\nusers:\n  - github: a\n    quota_gb: 201\n').error).toMatch(/^4:15: quota_gb must be .*200/);
    expect(bad('version: 1\nusers:\n  - github: a\n    quota_gb: 0\n').error).toMatch(/quota_gb/);
    expect(bad('version: 1\nusers:\n  - github: a\n    quota_gb: 1.5\n').error).toMatch(/whole number/);
    expect(bad('version: 1\nusers:\n  - github: a\n    cpus: 8.5\n').error).toMatch(/cpus/);
    expect(bad('version: 1\nusers:\n  - github: a\n    cpus: -1\n').error).toMatch(/cpus/);
    expect(bad('version: 1\nusers:\n  - github: a\n    pids: 8193\n').error).toMatch(/pids/);
    expect(bad('version: 1\nusers:\n  - github: a\n    max_running_projects: 9\n').error).toMatch(/max_running_projects/);
    expect(bad('version: 1\nusers:\n  - github: a\n    memory_gb: "8"\n').error).toMatch(/memory_gb must be a number/);
    expect(bad('version: 1\nusers:\n  - github: a\n    memory_gb: .nan\n').error).toMatch(/memory_gb/);
  });

  it('refuses bad ids and logins', () => {
    for (const id of ['0', '-1', '1.5', '"12"', '9007199254740993', 'null']) expect(bad(`version: 1\nusers:\n  - github: a\n    id: ${id}\n`).error).toMatch(/id must be/);
    expect(bad('version: 1\nusers:\n  - github: 123\n').error).toMatch(/github must be a string.*quote/);
    for (const login of ['-bad', 'sköll', '"a b"', '""', 'x'.repeat(40)])
      expect(bad(`version: 1\nusers:\n  - github: ${login}\n`).error, login).toMatch(/not a GitHub login|github must be/);
    expect(bad('version: 1\nusers:\n  - id: 5\n').error).toMatch(/^3:5: .*github/);
  });

  it('refuses a wrong shape anywhere', () => {
    expect(bad('').error).toMatch(/empty/);
    expect(bad('# only a comment\n').error).toMatch(/empty/);
    expect(bad('- a\n').error).toMatch(/^1:1: .*mapping/);
    expect(bad('users: []\n').error).toMatch(/version/);
    expect(bad('version: 2\nusers: []\n').error).toMatch(/^1:10: version must be 1/);
    expect(bad('version: "1"\nusers: []\n').error).toMatch(/version must be 1/);
    expect(bad('version: 1\n').error).toMatch(/users/);
    expect(bad('version: 1\nusers:\n').error).toMatch(/users must be a list/);
    expect(bad('version: 1\nusers: skmp\n').error).toMatch(/users must be a list/);
    expect(bad('version: 1\nusers:\n  - skmp\n').error).toMatch(/^3:5: .*mapping/);
    expect(bad('version: 1\nusers:\n  - github: a\n    ? [x]\n    : 1\n').error).toMatch(/key/);
  });

  it('refuses YAML features that have no place in an ACL', () => {
    expect(bad('version: 1\nusers:\n  - &u {github: a}\n  - *u\n').error).toMatch(/^4:5: .*alias/);
    expect(bad('version: 1\nusers:\n  - github: !foo a\n').error).toMatch(/^3:13: .*tag/i);
    expect(bad('version: 1\nusers:\n\t- github: a\n').error).toMatch(/^3:1: .*[Tt]ab/);
    expect(bad('version: 1\nusers: []\n---\nversion: 1\n').error).toMatch(/^3:1: .*document/);
    expect(bad('version: 1\nusers:\n  - github: "a\n').error).toMatch(/quote/);
    expect(bad('version: 1\nusers:\n  - <<: {github: a}\n').error).toMatch(/unknown key "<<"/);
  });

  it('reads YAML 1.2 only: a %YAML directive for another version is refused (finding #35)', () => {
    // under YAML 1.1, 0123 is octal (83) and 1:20 sexagesimal (80): the pin would point at another account
    expect(bad('%YAML 1.1\n---\nversion: 1\nusers:\n  - github: a\n    id: 0123\n').error).toMatch(/^1:1: .*YAML 1\.2/);
    expect(bad('%YAML 1.1\n---\nversion: 1\nusers:\n  - github: a\n    id: 1:20\n').error).toMatch(/YAML 1\.2/);
    expect(parseAcl('%YAML 1.2\n---\nversion: 1\nusers:\n  - github: a\n    id: 83\n', MAX)).toMatchObject({ ok: true, acl: { users: [{ github: 'a', id: 83 }] } });
  });

  it('takes an id only as a plain decimal whole number (finding #35)', () => {
    for (const id of ['0123', '0o17', '0x1F', '+5', '1e3', '1000.0', '1_000', "'5'"]) expect(bad(`version: 1\nusers:\n  - github: a\n    id: ${id}\n`).error, id).toMatch(/id must be/);
    expect(parseAcl('version: 1\nusers:\n  - github: a\n    id: 1000\n', MAX)).toMatchObject({ ok: true, acl: { users: [{ id: 1000 }] } });
  });

  it('refuses limits below what wsd accepts, so a valid ACL never names a workspace that cannot start (finding #35)', () => {
    expect(bad('version: 1\nusers:\n  - github: a\n    memory_gb: 0.01\n').error).toMatch(/memory_gb must be between 0\.0625/);
    expect(bad('version: 1\nusers:\n  - github: a\n    cpus: 0.05\n').error).toMatch(/cpus must be between 0\.1/);
    expect(bad('version: 1\nusers:\n  - github: a\n    pids: 10\n').error).toMatch(/pids must be between 64/);
    expect(bad('version: 1\nusers:\n  - github: a\n    memory_gb: 1e-300\n').error).toMatch(/memory_gb/);
    // the minimums themselves pass parseAcl and wsd's own check of ensure_workspace
    const text =
      `version: 1\nusers:\n  - github: a\n    quota_gb: ${ACL_LIMIT_MIN.quotaGb}\n    cpus: ${ACL_LIMIT_MIN.cpus}\n    memory_gb: ${ACL_LIMIT_MIN.memoryGb}\n` +
      `    pids: ${ACL_LIMIT_MIN.pids}\n    max_projects: ${ACL_LIMIT_MIN.maxProjects}\n    max_running_projects: ${ACL_LIMIT_MIN.maxRunningProjects}\n`;
    const r = parseAcl(text, MAX);
    if (!r.ok) throw new Error(r.error);
    const limits = { ...effectiveLimits(config, r.acl.users[0].overrides), tmpBytes: 1024 * 1024 };
    const line = JSON.stringify({ verb: 'ensure_workspace', user: 7, seq: 1, login: 'a', limits, version: '0.7.0-dev' });
    expect(parseWsdRequest(line)).toMatchObject({ ok: true });
  });

  it('never throws on random input (seeded)', () => {
    const seed = 4711;
    const rng = makeRng(seed);
    const alphabet = ['version', 'users', 'github', 'id', 'role', ':', ' ', '\n', '- ', '  ', '{', '}', '[', ']', '&a', '*a', '1', 'admin', '"', '#', '!', '\t', 'é'];
    for (let i = 0; i < 2000; i++) {
      let s = '';
      const n = rng.int(40);
      for (let j = 0; j < n; j++) s += rng.pick(alphabet);
      expect(() => parseAcl(s, MAX), `seed ${seed} input ${JSON.stringify(s)}`).not.toThrow();
    }
  });
});

describe('decideAcl (spec §13.3)', () => {
  const acl = (parseAcl(SPEC_EXAMPLE, MAX) as { ok: true; acl: import('../contracts').Acl }).acl;

  it('an entry with id matches that id, also after a GitHub rename', () => {
    const d = decideAcl(acl, { id: 1234567, login: 'skmp' }, config);
    expect(d).toEqual({ allowed: true, role: 'admin', limits: effectiveLimits(config, {}) });
    expect(decideAcl(acl, { id: 1234567, login: 'skmp-renamed' }, config)).toMatchObject({ allowed: true, role: 'admin' });
  });

  it('a pinned login used by another id is refused with cloud-acl-id-mismatch', () => {
    expect(decideAcl(acl, { id: 999, login: 'SKMP' }, config)).toMatchObject({ allowed: false, code: 'cloud-acl-id-mismatch' });
  });

  it('an entry without id matches the login ignoring case; its overrides apply in bytes', () => {
    const d = decideAcl(acl, { id: 55, login: 'Some-Artist' }, config);
    expect(d).toEqual({
      allowed: true,
      role: 'user',
      limits: { quotaBytes: 100 * GIB, cpus: 4, memoryBytes: 8 * GIB, pids: 2048, maxProjects: 20, maxRunningProjects: 4, maxAttachmentBytes: 50 * MIB },
    });
  });

  it('a renamed user named only by the old login is denied until the ACL is updated', () => {
    expect(decideAcl(acl, { id: 55, login: 'new-name' }, config)).toMatchObject({ allowed: false, code: 'cloud-acl-denied' });
  });

  it('nobody else gets in', () => {
    expect(decideAcl(acl, { id: 1, login: 'stranger' }, config)).toMatchObject({ allowed: false, code: 'cloud-acl-denied' });
    expect(decideAcl({ version: 1, users: [] }, { id: 1, login: 'skmp' }, config)).toMatchObject({ allowed: false, code: 'cloud-acl-denied' });
  });

  it('effectiveLimits converts GiB / MiB to bytes and keeps fractions whole', () => {
    expect(effectiveLimits(config, { memoryGb: 1.5, cpus: 0.5 })).toMatchObject({ memoryBytes: 1.5 * GIB, cpus: 0.5 });
  });
});

// ---------------------------------------------------------------------------------------------------------------

const POSIX = process.platform !== 'win32';
const ME = process.getuid?.() ?? -1;

describe.skipIf(!POSIX)('createAclSource: file checks and reloads — cloud mode is Linux-only (spec §13)', () => {
  let dir: string;
  let file: string;
  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-acl-'));
    file = path.join(dir, 'acl file.yaml');
  });
  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  const write = (text: string, mode = 0o640) => {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, text, { mode });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  };
  const source = (over: { insecureDev?: boolean } = {}, timers = manualTimers()) =>
    createAclSource({ path: file, config: testConfig({ aclPath: file, insecureDev: over.insecureDev ?? true }), clock: timers.clock, log: () => undefined, timers });

  it('loads a valid file owned by the current user with insecure_dev, with its SHA-256', async () => {
    write(SPEC_EXAMPLE);
    const s = source();
    const load = await s.reload();
    expect(load.ok).toBe(true);
    expect(load.sha256).toBe(createHash('sha256').update(SPEC_EXAMPLE).digest('hex'));
    expect(s.current()).toBe(load);
    expect(s.lastValid()).toBe(load);
    s.close();
  });

  it.skipIf(ME === 0)('requires root as the owner without insecure_dev (skipped when the tests run as root, who owns everything)', async () => {
    write(SPEC_EXAMPLE);
    const s = source({ insecureDev: false });
    const load = await s.reload();
    expect(load).toMatchObject({ ok: false });
    expect(!load.ok && load.error).toMatch(new RegExp(`owned by uid ${ME}.*root`));
    s.close();
  });

  it('refuses a file writable by group or others', async () => {
    for (const mode of [0o660, 0o646, 0o666]) {
      write(SPEC_EXAMPLE, mode);
      const s = source();
      const load = await s.reload();
      expect(!load.ok && load.error, mode.toString(8)).toMatch(/writable by group or others/);
      s.close();
    }
  });

  it('refuses a missing file, a folder, a symbolic link, a FIFO and a file over 1 MiB', async () => {
    const s = source();
    expect(await s.reload()).toMatchObject({ ok: false, error: expect.stringMatching(/does not exist/) });
    fs.mkdirSync(file);
    expect(await s.reload()).toMatchObject({ ok: false, error: expect.stringMatching(/not a regular file/) });
    fs.rmdirSync(file);
    const real = path.join(dir, 'real.yaml');
    fs.writeFileSync(real, SPEC_EXAMPLE, { mode: 0o640 });
    fs.symlinkSync(real, file);
    expect(await s.reload()).toMatchObject({ ok: false, error: expect.stringMatching(/symbolic link/) });
    fs.unlinkSync(file);
    execFileSync('mkfifo', [file]);
    expect(await s.reload()).toMatchObject({ ok: false, error: expect.stringMatching(/not a regular file/) });
    fs.unlinkSync(file);
    write('version: 1\nusers: []\n' + '#'.repeat(1024 * 1024));
    expect(await s.reload()).toMatchObject({ ok: false, error: expect.stringMatching(/1 MiB/) });
    write('version: 1\nusers: []\n' + '#'.repeat(1024 * 1024 - 30));
    expect((await s.reload()).ok).toBe(true);
    s.close();
  });

  it('refuses text that is not UTF-8', async () => {
    fs.writeFileSync(file, Buffer.from([0x76, 0x65, 0x72, 0xff, 0xfe, 0x0a]), { mode: 0o640 });
    const s = source();
    expect(await s.reload()).toMatchObject({ ok: false, error: expect.stringMatching(/UTF-8/) });
    s.close();
  });

  it('puts the path, line and column into a parse error, with the SHA-256', async () => {
    write('version: 1\nusers:\n  - github: a\n    quota: 5\n');
    const s = source();
    const load = await s.reload();
    expect(load).toMatchObject({ ok: false, error: `${file}:4:5: unknown key "quota" (allowed: github, id, role, quota_gb, cpus, memory_gb, pids, max_projects, max_running_projects)` });
    expect(load.sha256).toMatch(/^[0-9a-f]{64}$/);
    s.close();
  });

  it('an invalid file denies new logins while existing sessions keep the last valid ACL', async () => {
    write(SPEC_EXAMPLE);
    const s = source();
    const good = await s.reload();
    write('version: 1\nusers: [oops\n');
    const broken = await s.reload();
    expect(broken.ok).toBe(false);
    expect(s.current()).toBe(broken);
    expect(s.lastValid()).toBe(good);
    // a login decides against the fresh load
    expect(s.decide({ id: 1234567, login: 'skmp' }, broken)).toMatchObject({ allowed: false, code: 'cloud-acl-invalid' });
    // a session decides against the last valid ACL
    expect(s.decide({ id: 1234567, login: 'skmp' })).toMatchObject({ allowed: true, role: 'admin' });
    s.close();
  });

  it('a users revoke marker is a standing denial wherever the ACL is decided, until the ACL file changes (D5, finding #12)', async () => {
    write(SPEC_EXAMPLE);
    const s = source();
    const first = await s.reload();
    const skmp = { id: 1234567, login: 'skmp' };
    const artist = { id: 99, login: 'some-artist' };
    // pending (not yet applied by the gateway): denied whatever the file
    s.setRevocations(new Map([[skmp.id, { handled: false, aclSha256: null }]]));
    expect(s.decide(skmp)).toMatchObject({ allowed: false, code: 'cloud-acl-denied', reason: expect.stringContaining('users revoke') });
    expect(s.decide(skmp, first)).toMatchObject({ allowed: false, code: 'cloud-acl-denied' });
    expect(s.decide(artist)).toMatchObject({ allowed: true });
    // applied against this file: still denied while the file is the same …
    s.setRevocations(new Map([[skmp.id, { handled: true, aclSha256: first.sha256! }]]));
    expect(s.decide(skmp)).toMatchObject({ allowed: false });
    // … also while the file cannot be read (no SHA-256 to compare)
    fs.rmSync(file);
    await s.reload();
    expect(s.decide(skmp)).toMatchObject({ allowed: false });
    // … and lifted by a changed file
    write(SPEC_EXAMPLE + '  - github: newcomer\n');
    const changed = await s.reload();
    expect(s.decide(skmp)).toMatchObject({ allowed: true, role: 'admin' });
    expect(s.decide(skmp, changed)).toMatchObject({ allowed: true });
    expect(s.decide(skmp, first)).toMatchObject({ allowed: false });
    s.setRevocations(new Map());
    expect(s.decide(skmp, first)).toMatchObject({ allowed: true });
    s.close();
  });

  it('without any valid load every decision is cloud-acl-invalid (never allow)', async () => {
    const s = source();
    expect(s.decide({ id: 1234567, login: 'skmp' })).toMatchObject({ allowed: false, code: 'cloud-acl-invalid' });
    await s.reload();
    expect(s.decide({ id: 1234567, login: 'skmp' })).toMatchObject({ allowed: false, code: 'cloud-acl-invalid' });
    s.close();
  });

  it('reports changes (and only changes) to onChange', async () => {
    write(SPEC_EXAMPLE);
    const s = source();
    const seen: AclLoad[] = [];
    s.onChange((l) => seen.push(l));
    await s.reload();
    await s.reload();
    expect(seen).toHaveLength(1);
    write(SPEC_EXAMPLE + '  - github: third\n');
    await s.reload();
    write('nope: 1\n');
    await s.reload();
    await s.reload();
    expect(seen.map((l) => l.ok)).toEqual([true, true, false]);
    s.close();
  });

  it('notices an edit within the 10 s check, without a login', async () => {
    write(SPEC_EXAMPLE);
    const timers = manualTimers();
    const s = source({}, timers);
    await s.reload();
    const seen: AclLoad[] = [];
    s.onChange((l) => seen.push(l));
    await timers.advance(10_000);
    expect(seen).toHaveLength(0);
    write('version: 1\nusers: []\n');
    await timers.advance(9_999);
    expect(seen).toHaveLength(0);
    await timers.advance(1);
    expect(seen).toHaveLength(1);
    expect(s.current()).toMatchObject({ ok: true, acl: { users: [] } });
    // a chmod that makes the file group-writable changes ctime and is noticed too
    fs.chmodSync(file, 0o660);
    await timers.advance(10_000);
    expect(s.current().ok).toBe(false);
    s.close();
    expect(timers.active()).toBe(0);
  });

  it('serializes concurrent reloads: the last one reflects the file', async () => {
    write(SPEC_EXAMPLE);
    const s = source();
    const loads = Promise.all(Array.from({ length: 10 }, () => s.reload()));
    write('version: 1\nusers: []\n');
    const last = await s.reload();
    await loads;
    expect(s.current()).toBe(last);
    expect(last).toMatchObject({ ok: true, acl: { users: [] } });
    s.close();
  });
});
