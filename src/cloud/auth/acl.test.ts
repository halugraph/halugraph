import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeRng } from '../../shared/testHelpers';
import type { AclLoad } from '../contracts';
import { parseWsdRequest } from '../wsd/protocol';
import { ACL_LIMIT_MIN, aclEntryFingerprint, createAclSource, decideAcl, effectiveLimits, entryFingerprintIn, parseAcl, readAclFile, revocationStands, yamlProblemText, zipLimits } from './acl';
import { hashPasswordSync, PASSWORD_ID_BASE } from './passwords';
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
      `    pids: ${ACL_LIMIT_MIN.pids}\n    max_projects: ${ACL_LIMIT_MIN.maxProjects}\n    max_running_projects: ${ACL_LIMIT_MIN.maxRunningProjects}\n` +
      `    net_down_mbit: ${ACL_LIMIT_MIN.netDownMbit}\n    net_up_mbit: ${ACL_LIMIT_MIN.netUpMbit}\n`;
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

describe('network caps per user (spec §13.4 Resources): net_down_mbit / net_up_mbit like cpus / memory_gb', () => {
  const NET_MAX = { ...MAX, netDownMbit: 1000, netUpMbit: 500 };

  it('an override within limits_max reaches the decision; without one the cloud.yaml caps (or none) apply', () => {
    const r = parseAcl('version: 1\nusers:\n  - github: fast\n    id: 7\n    net_down_mbit: 1000\n    net_up_mbit: 500\n  - github: plain\n    id: 8\n', NET_MAX);
    if (!r.ok) throw new Error(r.error);
    expect(r.acl.users[0].overrides).toEqual({ netDownMbit: 1000, netUpMbit: 500 });
    const capped = { ...config, limits: { ...config.limits, netDownMbit: 100, netUpMbit: 50 } };
    expect(decideAcl(r.acl, { id: 7, login: 'fast' }, capped)).toMatchObject({ allowed: true, limits: { netDownMbit: 1000, netUpMbit: 500 } });
    expect(decideAcl(r.acl, { id: 8, login: 'plain' }, capped)).toMatchObject({ allowed: true, limits: { netDownMbit: 100, netUpMbit: 50 } });
    // no cap anywhere: no key (wsd shapes nothing)
    const none = decideAcl(r.acl, { id: 8, login: 'plain' }, config);
    expect(none.allowed && none.limits).not.toHaveProperty('netDownMbit');
    expect(none.allowed && none.limits).not.toHaveProperty('netUpMbit');
  });

  it('refuses a cap above limits_max, below 1 Mbit or not whole (never clamped)', () => {
    for (const [line, re] of [
      ['net_down_mbit: 1001', /net_down_mbit must be between 1 and 1000/],
      ['net_up_mbit: 501', /net_up_mbit must be between 1 and 500/],
      ['net_up_mbit: 0', /net_up_mbit must be between 1 and 500/],
      ['net_down_mbit: 99.5', /net_down_mbit must be a whole number/],
      ['net_down_mbit: fast', /net_down_mbit must be a number/],
    ] as const) {
      const r = parseAcl(`version: 1\nusers:\n  - github: a\n    ${line}\n`, NET_MAX);
      expect(r.ok, line).toBe(false);
      expect((r as { error: string }).error, line).toMatch(re);
    }
    // a limits_max without network caps (a configuration built in code): wsd's own bound
    expect(parseAcl('version: 1\nusers:\n  - github: a\n    net_down_mbit: 10000\n', MAX).ok).toBe(true);
    expect(parseAcl('version: 1\nusers:\n  - github: a\n    net_down_mbit: 10001\n', MAX).ok).toBe(false);
  });

  it('a password ACL takes them too', () => {
    const r = parseAcl('version: 1\nusers:\n  - login: alice\n    net_up_mbit: 20\n', NET_MAX, 'password');
    expect(r).toMatchObject({ ok: true, acl: { users: [{ login: 'alice', overrides: { netUpMbit: 20 } }] } });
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
// auth: password — the ACL is also the password file (spec §13.3 Password sign-in)

/** Cheap hashes for the tests (N 2^14; real ones use 2^15). */
const H1 = hashPasswordSync('alice-demo', { n: 16384 });
const H2 = hashPasswordSync('bob-demo', { n: 16384 });
const PW_EXAMPLE = `# /etc/halugraph/acl.yaml — root:halugraph 0640 (auth: password)
version: 1
users:
  - login: alice
    password: ${H1}
    role: admin
  - login: bob
    password: ${H2}
    quota_gb: 20
`;

function badPw(text: string) {
  const r = parseAcl(text, MAX, 'password');
  if (r.ok) throw new Error(`expected invalid: ${text}`);
  return r;
}

describe('parseAcl with auth: password (spec §13.3 Password sign-in)', () => {
  it('parses the example of the spec (with real hashes): login, password hash, role and limits; admins need no id', () => {
    expect(parseAcl(PW_EXAMPLE, MAX, 'password')).toEqual({
      ok: true,
      acl: {
        version: 1,
        users: [
          { login: 'alice', password: H1, role: 'admin', overrides: {} },
          { login: 'bob', password: H2, role: 'user', overrides: { quotaGb: 20 } },
        ],
      },
    });
  });

  it('the spec example as printed (placeholder hashes) is invalid, like any text that is not a hash', () => {
    const r = badPw('version: 1\nusers:\n  - login: alice\n    password: scrypt$32768$8$1$<salt base64>$<hash base64>\n');
    expect(r.error).toMatch(/^4:15: password: the salt must be 16 bytes/);
  });

  it('an entry without a password is valid (that user cannot sign in until acl passwd sets one)', () => {
    expect(parseAcl('version: 1\nusers:\n  - login: carol\n', MAX, 'password')).toEqual({ ok: true, acl: { version: 1, users: [{ login: 'carol', role: 'user', overrides: {} }] } });
  });

  it('the kind follows auth: a GitHub entry in a password file is invalid, with line:column and what to do', () => {
    const r = badPw(`version: 1\nusers:\n  - login: alice\n    password: ${H1}\n  - github: skmp\n    id: 1234567\n`);
    expect([r.line, r.column]).toEqual([5, 5]);
    expect(r.error).toMatch(/^5:5: github: is for auth: github.*auth: password.*login: and password:/);
    expect(badPw('version: 1\nusers:\n  - login: alice\n    id: 5\n').error).toMatch(/^4:5: id: is for GitHub users/);
  });

  it('…and a password entry in a GitHub ACL is invalid', () => {
    const r = bad(`version: 1\nusers:\n  - github: skmp\n    id: 1\n  - login: alice\n    password: ${H1}\n`);
    expect([r.line, r.column]).toEqual([5, 5]);
    expect(r.error).toMatch(/^5:5: login: and password: are for auth: password.*cloud\.yaml.*github: <login>/);
    expect(bad(`version: 1\nusers:\n  - github: skmp\n    password: ${H1}\n`).error).toMatch(/^4:5: login: and password: are for auth: password/);
    // the default kind is github
    expect(parseAcl(PW_EXAMPLE, MAX).ok).toBe(false);
    expect(parseAcl(SPEC_EXAMPLE, MAX, 'github').ok).toBe(true);
    expect(parseAcl(SPEC_EXAMPLE, MAX, 'password').ok).toBe(false);
  });

  it('logins follow LOGIN_RE (they become URLs) and are unique ignoring case', () => {
    for (const login of ['-bad', 'sköll', '"a b"', '""', 'x'.repeat(40), '_x', 'a/b', '"alice\\n"', '..'])
      expect(badPw(`version: 1\nusers:\n  - login: ${login}\n`).error, login).toMatch(/^3:\d+: .*(not a valid login|login must be)/);
    expect(badPw('version: 1\nusers:\n  - login: 123\n').error).toMatch(/login must be a string.*quote/);
    expect(parseAcl('version: 1\nusers:\n  - login: "123"\n  - login: a_b1\n  - login: x-y\n', MAX, 'password').ok).toBe(true);
    expect(badPw('version: 1\nusers:\n  - login: alice\n  - login: ALICE\n').error).toMatch(/^4:5: .*"ALICE".*twice/);
    expect(badPw(`version: 1\nusers:\n  - password: ${H1}\n`).error).toMatch(/^3:5: a user needs login:/);
    expect(badPw('version: 1\nusers:\n  - role: admin\n').error).toMatch(/^3:5: a user needs login:/);
  });

  it('checks every hash at load: format and bounds, with line:column — never echoing the hash', () => {
    const secretish = 'scrypt$32768$8$1$U0VDUkVULVNBTFQtMTIzNA==$notbase64!!';
    const r = badPw(`version: 1\nusers:\n  - login: alice\n    password: ${secretish}\n`);
    expect(r.error).toMatch(/^4:15: password: the hash must be 32 bytes/);
    expect(r.error).not.toContain('U0VDUkVULVNBTFQtMTIzNA');
    expect(badPw(`version: 1\nusers:\n  - login: alice\n    password: ${H1.replace('$16384$', '$1024$')}\n`).error).toMatch(/^4:15: password: N must be a power of two/);
    expect(badPw(`version: 1\nusers:\n  - login: alice\n    password: ${H1.replace('$8$1$', '$8$9$')}\n`).error).toMatch(/p must be/);
    expect(badPw('version: 1\nusers:\n  - login: alice\n    password: hunter2hunter2\n').error).not.toContain('hunter2');
    // a YAML error on the hash's line never quotes the line either
    const unterminated = badPw(`version: 1\nusers:\n  - login: alice\n    password: "${H1}\n`).error;
    expect(unterminated).not.toContain(H1.split('$')[5]);
    expect(unterminated).not.toContain(H1.split('$')[4]);
    for (const v of ['42', 'null', '""', '[a]', '{a: 1}']) expect(badPw(`version: 1\nusers:\n  - login: alice\n    password: ${v}\n`).error, v).toMatch(/password must be a hash/);
  });

  it('never quotes any part of a password line — a plaintext password pasted by mistake (a YAML tag, a block header, a bad escape, flow style …) stays out of every error', () => {
    const S = 'Hunter2Secret';
    const cases = [
      `password: !${S}`, `password: !!${S}`, `password: ${S}: x`, `password: "${S}`, `password: '${S}`, `password: [${S}`, `password: {${S}`,
      `password: @${S}`, `password: \`${S}`, `password: %${S}`, `password: &${S} x`, `password: *${S}`, `password: ${S}\n    ${S}2: y`,
      `password: - ${S}`, `password: ? ${S}`, `password: ${S} # c`, `password: "${S}\\q"`, `password: !<${S}> x`, `password: ${S}\t`,
      `password: |\n      ${S}`, `password: ${S}, x`, `password: >-\n  ${S}`, `password: "\\x${S}"`, `password: ${S}]`, `password: ${S}}`, `password: !${S} x`,
      `${S}: x`, `password:\n      ${S}: y`, `password: ${S}\n  - z`, `password: "${S}" x`, `password: '${S}' x`, `password: ${S}\n${S}`,
      `password: "ab\n      c\\q${S}"`, `password: |${S}\n      x`, `password: >${S}`, `password: "\\u${S}"`, `password: ${S} : x`, `password: ${S}"`,
      `password: [a, ${S}: b: c]`, `password: {a: ${S}`, `password: "a" ${S}`, `password ${S}`, `password: !!str ${S}`, `password: !!binary ${S}`,
      `password: ${S}\n    password: ${S}`, `password: &a ${S}\n    role: *a`, `password: ${S}\n    ${S}`, `PASSWORD: ${S}`, `"password": !${S}`,
    ];
    const parts = Array.from({ length: S.length - 3 }, (_, i) => S.slice(i, i + 4));
    for (const c of cases)
      for (const text of [`version: 1\nusers:\n  - login: alice\n    ${c}\n`, `version: 1\nusers:\n  - {login: alice, ${c.replace(/\n/g, ' ')}}\n`]) {
        const r = parseAcl(text, MAX, 'password');
        expect(r.ok, text).toBe(false);
        if (!r.ok) for (const part of parts) expect(r.error, `${JSON.stringify(text)} → ${r.error}`).not.toContain(part);
      }
    // what they say instead (still with line:column)
    expect(badPw(`version: 1\nusers:\n  - login: alice\n    password: !${S}\n`).error).toBe('4:15: tags (!name) are not allowed in the ACL');
    expect(badPw(`version: 1\nusers:\n  - login: alice\n    password: |${S}\n`).error).toMatch(/^4:\d+: password: not valid YAML here \(the value is not shown\)/);
    expect(badPw(`version: 1\nusers:\n  - login: alice\n    ${S}: x\n`).error).toMatch(/^4:5: unknown key \(not shown: keys here are plain words; allowed: login, password/);
    // on a password line (flow style) what a schema error would quote is left out, the rest stays
    expect(badPw(`version: 1\nusers:\n  - {login: alice, password: ${H1}}\n  - {login: ALICE, password: ${H2}}\n`).error).toBe(
      '4:5: the user (not shown) is listed twice (logins are compared ignoring case)',
    );
    // tags are refused everywhere, and a key that is a plain word is still named
    expect(badPw('version: 1\nusers:\n  - login: alice\n    role: !admin user\n').error).toBe('4:11: tags (!name) are not allowed in the ACL');
    expect(badPw('version: 1\nusers:\n  - login: alice\n    Role: admin\n').error).toMatch(/^4:5: unknown key "Role"/);
  });

  it('YAML library messages that quote the source never reach an error — on any line (a password under a misspelled key, a directive line): fixed texts, line:column kept', () => {
    const S = 'Qz7Hunter2Secret';
    const parts = Array.from({ length: S.length - 3 }, (_, i) => S.slice(i, i + 4));
    const user = (line: string) => `version: 1\nusers:\n  - login: alice\n    ${line}\n`;
    const cases = [
      // block scalar headers with extra characters, under keys that are not "password"
      ...['passwd', 'pasword', 'pw', 'secret', 'pass'].flatMap((k) => ['|', '>', '|-', '>+', '|2'].map((h) => user(`${k}: ${h}${S}`))),
      user(`pw: |-${S}\n      x`),
      `secret: >${S}\nversion: 1\nusers: []\n`,
      `version: 1\nusers:\n  - {login: alice, passwd: |${S}}\n`,
      // directives: an unknown one, a YAML version that is no version, a pasted line that starts with %
      `%${S}\n---\nversion: 1\nusers: []\n`,
      `%${S} more words\n---\nversion: 1\nusers: []\n`,
      `%YAML ${S}\n---\nversion: 1\nusers: []\n`,
      `%YAML 1.1 ${S}\n---\nversion: 1\nusers: []\n`,
      `%TAG ${S}\n---\nversion: 1\nusers: []\n`,
      // escapes that quote what follows them
      ...['\\U', '\\u', '\\x', '\\q', '\\'].map((e) => user(`passwd: "${e}${S}"`)),
      // what the lexer cannot read ("Not a YAML token: …"), and the parser's errors that add the token's text
      user(`passwd: |\t${S}[*`),
      `version: 1\nusers: | ,${S}/~\n  - login: alice\n`,
      user(`passwd: ]${S}`),
      user(`passwd: ${S}\u0001`),
      `${S}\u0001\nversion: 1\nusers: []\n`,
    ];
    for (const text of cases)
      for (const kind of ['password', 'github'] as const) {
        const r = parseAcl(text, MAX, kind);
        expect(r.ok, text).toBe(false);
        if (!r.ok) {
          for (const part of parts) expect(r.error, `${kind} ${JSON.stringify(text)} → ${r.error}`).not.toContain(part);
          expect(r.error, text).toMatch(/^\d+:\d+: /);
        }
      }
    // a password pasted after the login (a list of "user password" lines) is not shown; a one-word typo still is
    for (const kind of ['password', 'github'] as const) {
      const key = kind === 'password' ? 'login' : 'github';
      const r = parseAcl(`version: 1\nusers:\n  - ${key}: alice ${S}\n`, MAX, kind);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toMatch(/^3:\d+: the value \(not shown: a login is one word\) is not a (valid|GitHub) login/);
        for (const part of parts) expect(r.error).not.toContain(part);
      }
      expect((parseAcl(`version: 1\nusers:\n  - ${key}: alice.x\n`, MAX, kind) as { error: string }).error).toMatch(/^3:\d+: "alice.x" is not a/);
    }
    // every library message that carries source text is replaced, whatever the input that brings it (yamlProblemText)
    for (const [code, message] of [
      ['UNEXPECTED_TOKEN', `Block scalar header includes extra characters: |${S}`],
      ['BAD_DIRECTIVE', `Unknown directive %${S}`],
      ['BAD_DIRECTIVE', `Unsupported YAML version ${S}`],
      ['BAD_DQ_ESCAPE', `Invalid escape sequence \\U${S.slice(0, 8)}`],
      ['UNEXPECTED_TOKEN', `Not a YAML token: ${S}`],
      ['UNEXPECTED_TOKEN', `Not a YAML token: ${S}: "${S}"`],
      ['UNEXPECTED_TOKEN', `Unexpected scalar token in YAML stream: "${S}"`],
      ['UNEXPECTED_TOKEN', `Unexpected flow-seq-end token in YAML document: "]${S}"`],
      ['UNEXPECTED_TOKEN', `Unexpected ${S} in collection`],
      ['BAD_PROP_ORDER', `Anchors and tags must be after the ${S} indicator`],
      ['RESOURCE_EXHAUSTION', `Maximum call stack size exceeded ${S}`],
      ['NEW_CODE', `Something new: ${S}`],
      ['not a code', S],
    ]) {
      const text = yamlProblemText(code, message);
      for (const part of parts) expect(text, `${code} ${message} → ${text}`).not.toContain(part);
      expect(text).toMatch(/not shown/);
    }
    expect(yamlProblemText('UNEXPECTED_TOKEN', 'Unexpected flow-seq-end token in YAML stream: "]"')).toBe('Unexpected flow-seq-end token in YAML stream: "]"');
    expect(yamlProblemText('MISSING_CHAR', 'Missing , or : between flow map items')).toBe('Missing , or : between flow map items');
    expect(yamlProblemText('RESOURCE_EXHAUSTION', 'x')).toBe('not valid YAML here (resource exhaustion; the text is not shown)');
    // the verifier's examples, word for word
    expect(badPw(user(`passwd: |${S}`)).error).toBe('4:14: a block scalar header (| or >) with extra characters (not shown)');
    expect(badPw(`%${S}\n---\nversion: 1\nusers: []\n`).error).toBe('1:1: a directive the ACL does not take (not shown): it allows only %YAML 1.2');
    expect(badPw(`%YAML 2.0\n---\nversion: 1\nusers: []\n`).error).toBe('1:7: a directive the ACL does not take (not shown): it allows only %YAML 1.2');
    expect(badPw(user(`passwd: "\\U${S}"`)).error).toBe('4:14: an escape sequence (\\…) that is not valid in a double-quoted string (not shown)');
    // library messages that quote nothing still say what is wrong
    expect(bad('version: 1\nusers:\n  - github: a\n    github: b\n').error).toBe('4:5: Map keys must be unique');
    expect(bad('version: 1\nusers:\n  - github: "a\n').error).toBe('4:1: Missing closing "quote');
    expect(bad('version: 1\nusers:\n  - {github: a} x\n').error).toBe('3:17: Unexpected scalar at node end');
    expect(bad('version: 1\nusers: []\n]\n').error).toBe('3:1: Unexpected flow-seq-end token in YAML stream: "]"');
    expect(badPw(user(`passwd: |\t${S}[*`)).error).toMatch(/^4:\d+: (not valid YAML here \(unexpected token; the text is not shown\)|a block scalar header \(\| or >\) with extra characters \(not shown\))$/);
    expect(bad('version: 1\nusers:\n  - github: a\n   x\n').error).toMatch(/^4:\d+: [A-Z][a-z]/);
    expect(bad('version: 1\nusers: [a\n').error).toMatch(/^\d+:\d+: Flow sequence (must end|in block collection must be sufficiently indented and end) with a \]$/);
  });

  it('limits and roles are checked as for GitHub entries', () => {
    expect(badPw('version: 1\nusers:\n  - login: a\n    quota_gb: 201\n').error).toMatch(/^4:15: quota_gb must be/);
    expect(badPw('version: 1\nusers:\n  - login: a\n    role: root\n').error).toMatch(/role must be admin or user/);
    expect(badPw('version: 1\nusers:\n  - login: a\n    pasword: x\n').error).toMatch(/^4:5: unknown key "pasword" \(allowed: login, password, role/);
  });

  it('never throws on random input (seeded)', () => {
    const seed = 8128;
    const rng = makeRng(seed);
    const alphabet = ['version', 'users', 'login', 'password', 'github', 'id', 'role', ':', ' ', '\n', '- ', '  ', '{', '}', '1', 'admin', '"', H1, 'scrypt$', '$'];
    for (let i = 0; i < 2000; i++) {
      let s = '';
      const n = rng.int(40);
      for (let j = 0; j < n; j++) s += rng.pick(alphabet);
      expect(() => parseAcl(s, MAX, 'password'), `seed ${seed} input ${JSON.stringify(s)}`).not.toThrow();
    }
  });
});

describe('the publish key of both entry kinds (spec §13.13 Who may publish)', () => {
  it('reads publish: true / false as written; absent stays absent (both kinds)', () => {
    const gh = parseAcl('version: 1\nusers:\n  - github: alice\n    id: 7\n    publish: true\n  - github: bob\n    publish: false\n  - github: carol\n', MAX);
    expect(gh).toEqual({
      ok: true,
      acl: {
        version: 1,
        users: [
          { github: 'alice', id: 7, role: 'user', overrides: {}, publish: true },
          { github: 'bob', role: 'user', overrides: {}, publish: false },
          { github: 'carol', role: 'user', overrides: {} },
        ],
      },
    });
    const pw = parseAcl(`version: 1\nusers:\n  - login: alice\n    password: ${H1}\n    publish: true\n    role: admin\n  - login: bob\n    publish: false\n  - login: carol\n`, MAX, 'password');
    expect(pw).toEqual({
      ok: true,
      acl: {
        version: 1,
        users: [
          { login: 'alice', password: H1, role: 'admin', overrides: {}, publish: true },
          { login: 'bob', role: 'user', overrides: {}, publish: false },
          { login: 'carol', role: 'user', overrides: {} },
        ],
      },
    });
  });

  it('refuses anything but a boolean, with line:column (YAML 1.2: yes / no / on / 1 are not booleans)', () => {
    for (const v of ['yes', 'no', 'on', '1', '0', '"true"', "'false'", 'null', '[true]', '{a: 1}']) {
      const r = bad(`version: 1\nusers:\n  - github: alice\n    publish: ${v}\n`);
      expect(r.error, v).toMatch(/^4:\d+: publish must be true or false$/);
    }
    expect(badPw('version: 1\nusers:\n  - login: alice\n    publish: yes\n').error).toMatch(/^4:14: publish must be true or false$/);
    // the allowed keys name it
    expect(bad('version: 1\nusers:\n  - github: a\n    publsh: true\n').error).toMatch(/unknown key "publsh" \(allowed: github, id, role, publish, /);
    expect(badPw('version: 1\nusers:\n  - login: a\n    publsh: true\n').error).toMatch(/unknown key "publsh" \(allowed: login, password, role, publish, /);
  });

  it('decideAcl carries the entry\'s publish key as written (absent when the entry has none); a refusal never does', () => {
    const acl = (parseAcl('version: 1\nusers:\n  - github: alice\n    id: 7\n    publish: true\n  - github: bob\n    publish: false\n  - github: carol\n', MAX) as { ok: true; acl: import('../contracts').Acl }).acl;
    expect(decideAcl(acl, { id: 7, login: 'alice' }, config)).toEqual({ allowed: true, role: 'user', limits: effectiveLimits(config, {}), publish: true });
    expect(decideAcl(acl, { id: 8, login: 'Bob' }, config)).toEqual({ allowed: true, role: 'user', limits: effectiveLimits(config, {}), publish: false });
    const carol = decideAcl(acl, { id: 9, login: 'carol' }, config);
    expect(carol).toEqual({ allowed: true, role: 'user', limits: effectiveLimits(config, {}) });
    expect('publish' in carol).toBe(false);
    expect(decideAcl(acl, { id: 99, login: 'alice' }, config)).toEqual({ allowed: false, code: 'cloud-acl-id-mismatch', reason: expect.any(String) });
    const pw = (parseAcl(`version: 1\nusers:\n  - login: alice\n    password: ${H1}\n    publish: true\n`, MAX, 'password') as { ok: true; acl: import('../contracts').Acl }).acl;
    expect(decideAcl(pw, { id: PASSWORD_ID_BASE + 1, login: 'alice' }, config)).toMatchObject({ allowed: true, publish: true });
  });

  it('the ACL source decides with it (and a revoke still denies)', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-acl-publish-'));
    try {
      const file = path.join(dir, 'acl ü.yaml');
      await fsp.writeFile(file, 'version: 1\nusers:\n  - github: alice\n    id: 7\n    publish: true\n', { mode: 0o600 });
      const src = createAclSource({ path: file, config: { ...config, aclPath: file, insecureDev: true }, clock: { now: () => 1 }, log: () => undefined, timers: manualTimers() });
      try {
        await src.reload();
        expect(src.decide({ id: 7, login: 'alice' })).toMatchObject({ allowed: true, publish: true });
        src.setRevocations(new Map([[7, { handled: false, aclSha256: null }]]));
        expect(src.decide({ id: 7, login: 'alice' })).toMatchObject({ allowed: false, code: 'cloud-acl-denied' });
      } finally {
        src.close();
      }
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('aclEntryFingerprint: the entry that decides a user, for standing revocations (spec §13.3)', () => {
  const gh = (t: string) => {
    const r = parseAcl(t, MAX);
    if (!r.ok) throw new Error(r.error);
    return r.acl;
  };
  const pw = (t: string) => {
    const r = parseAcl(t, MAX, 'password');
    if (!r.ok) throw new Error(r.error);
    return r.acl;
  };
  it('finds the entry decideAcl uses: by id (also after a rename), else by login ignoring case; none → "none"', () => {
    const acl = gh('version: 1\nusers:\n  - github: skmp\n    id: 7\n  - github: Artist\n');
    const pinned = aclEntryFingerprint(acl, { id: 7, login: 'skmp' });
    expect(pinned).toMatch(/^[0-9a-f]{64}$/);
    expect(aclEntryFingerprint(acl, { id: 7, login: 'renamed' })).toBe(pinned);
    expect(aclEntryFingerprint(acl, { id: 99, login: 'artist' })).toBe(aclEntryFingerprint(acl, { id: 98, login: 'ARTIST' }));
    expect(aclEntryFingerprint(acl, { id: 99, login: 'artist' })).not.toBe(pinned);
    expect(aclEntryFingerprint(acl, { id: 5, login: 'nobody' })).toBe('none');
    // a GitHub entry never stands for a password user, nor the other way round
    expect(aclEntryFingerprint(acl, { id: PASSWORD_ID_BASE + 1, login: 'artist' })).toBe('none');
    const p = pw(`version: 1\nusers:\n  - login: artist\n    password: ${H1}\n`);
    expect(aclEntryFingerprint(p, { id: 99, login: 'artist' })).toBe('none');
    expect(aclEntryFingerprint(p, { id: PASSWORD_ID_BASE + 1, login: 'Artist' })).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes with what the entry says (role, limits, id, password), not with comments, key order or the login’s case', () => {
    const base = pw(`version: 1\nusers:\n  - login: alice\n    password: ${H1}\n    role: admin\n    quota_gb: 5\n`);
    const who = { id: PASSWORD_ID_BASE + 1, login: 'alice' };
    const f = aclEntryFingerprint(base, who);
    expect(aclEntryFingerprint(pw(`# c\nversion: 1\nusers:\n  - quota_gb: 5 # five\n    role: admin\n    password: ${H1}\n    login: ALICE\n`), who)).toBe(f);
    expect(aclEntryFingerprint(pw(`version: 1\nusers:\n  - login: bob\n  - login: alice\n    password: ${H1}\n    role: admin\n    quota_gb: 5\n`), who)).toBe(f);
    for (const t of [
      `version: 1\nusers:\n  - login: alice\n    password: ${H2}\n    role: admin\n    quota_gb: 5\n`,
      `version: 1\nusers:\n  - login: alice\n    password: ${H1}\n    quota_gb: 5\n`,
      `version: 1\nusers:\n  - login: alice\n    password: ${H1}\n    role: admin\n    quota_gb: 6\n`,
      `version: 1\nusers:\n  - login: alice\n    role: admin\n    quota_gb: 5\n`,
    ])
      expect(aclEntryFingerprint(pw(t), who), t).not.toBe(f);
    const ghBase = aclEntryFingerprint(gh('version: 1\nusers:\n  - github: skmp\n'), { id: 7, login: 'skmp' });
    expect(aclEntryFingerprint(gh('version: 1\nusers:\n  - github: skmp\n    id: 7\n'), { id: 7, login: 'skmp' })).not.toBe(ghBase);
  });

  it('(spec §13.13) the publish key is part of what the entry says: setting, changing or removing it is an entry change', () => {
    const who = { id: PASSWORD_ID_BASE + 1, login: 'alice' };
    const without = aclEntryFingerprint(pw(`version: 1\nusers:\n  - login: alice\n    password: ${H1}\n`), who);
    const yes = aclEntryFingerprint(pw(`version: 1\nusers:\n  - login: alice\n    password: ${H1}\n    publish: true\n`), who);
    const no = aclEntryFingerprint(pw(`version: 1\nusers:\n  - login: alice\n    password: ${H1}\n    publish: false\n`), who);
    expect(new Set([without, yes, no]).size).toBe(3);
    // where the key stands does not matter
    expect(aclEntryFingerprint(pw(`version: 1\nusers:\n  - publish: true\n    login: alice\n    password: ${H1}\n`), who)).toBe(yes);
    const ghWho = { id: 7, login: 'skmp' };
    expect(aclEntryFingerprint(gh('version: 1\nusers:\n  - github: skmp\n    id: 7\n    publish: true\n'), ghWho)).not.toBe(aclEntryFingerprint(gh('version: 1\nusers:\n  - github: skmp\n    id: 7\n'), ghWho));
  });

  it('an entry without the publish key keeps the fingerprint it had before the key existed (a standing revoke is not lifted by an upgrade)', () => {
    // the canonical form of releases before §13.13: [github, login, id, password, role, limits]
    const before = (canonical: unknown[]) => createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
    expect(aclEntryFingerprint(gh('version: 1\nusers:\n  - github: Skmp\n    id: 7\n    role: admin\n    quota_gb: 5\n'), { id: 7, login: 'skmp' })).toBe(before(['skmp', null, 7, null, 'admin', [['quotaGb', 5]]]));
    expect(aclEntryFingerprint(pw(`version: 1\nusers:\n  - login: Alice\n    password: ${H1}\n`), { id: PASSWORD_ID_BASE + 1, login: 'alice' })).toBe(before([null, 'alice', null, H1, 'user', []]));
  });
});

describe('decideAcl with password entries (spec §13.3)', () => {
  const acl = (parseAcl(PW_EXAMPLE, MAX, 'password') as { ok: true; acl: import('../contracts').Acl }).acl;
  const pw = (n: number) => PASSWORD_ID_BASE + n;

  it('a password user (an id of the password range) matches by login ignoring case, with role and limits', () => {
    expect(decideAcl(acl, { id: pw(1), login: 'Alice' }, config)).toEqual({ allowed: true, role: 'admin', limits: effectiveLimits(config, {}) });
    expect(decideAcl(acl, { id: pw(2), login: 'bob' }, config)).toMatchObject({ allowed: true, role: 'user', limits: { quotaBytes: 20 * GIB } });
    expect(decideAcl(acl, { id: pw(3), login: 'carol' }, config)).toMatchObject({ allowed: false, code: 'cloud-acl-denied' });
  });

  it('a password entry never matches a GitHub profile of the same login (a switch from auth: github keeps old sessions out)', () => {
    expect(decideAcl(acl, { id: 1234567, login: 'alice' }, config)).toMatchObject({ allowed: false, code: 'cloud-acl-denied' });
    expect(decideAcl(acl, { id: PASSWORD_ID_BASE, login: 'alice' }, config)).toMatchObject({ allowed: false, code: 'cloud-acl-denied' });
  });

  it('a GitHub entry never matches a password profile of the same login (a switch to auth: github)', () => {
    const gh = (parseAcl('version: 1\nusers:\n  - github: alice\n  - github: skmp\n    id: 1234567\n', MAX) as { ok: true; acl: import('../contracts').Acl }).acl;
    expect(decideAcl(gh, { id: 77, login: 'alice' }, config)).toMatchObject({ allowed: true });
    expect(decideAcl(gh, { id: pw(1), login: 'alice' }, config)).toMatchObject({ allowed: false, code: 'cloud-acl-denied' });
    expect(decideAcl(gh, { id: pw(1), login: 'skmp' }, config)).toMatchObject({ allowed: false });
    // 2^50 itself is no GitHub id either (and no password user's: n ≥ 1)
    expect(decideAcl(gh, { id: PASSWORD_ID_BASE, login: 'alice' }, config)).toMatchObject({ allowed: false, code: 'cloud-acl-denied' });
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
  const source = (over: { insecureDev?: boolean; auth?: 'github' | 'password' } = {}, timers = manualTimers()) =>
    createAclSource({
      path: file,
      config: testConfig({ aclPath: file, insecureDev: over.insecureDev ?? true, auth: over.auth ?? 'github' }),
      clock: timers.clock,
      log: () => undefined,
      timers,
    });

  it('auth: password reads the file as a password file; a GitHub ACL there is invalid (and the other way round)', async () => {
    write(PW_EXAMPLE);
    const pwSource = source({ auth: 'password' });
    const load = await pwSource.reload();
    expect(load).toMatchObject({ ok: true, acl: { users: [{ login: 'alice', role: 'admin' }, { login: 'bob' }] } });
    expect(pwSource.decide({ id: PASSWORD_ID_BASE + 1, login: 'alice' })).toMatchObject({ allowed: true, role: 'admin' });
    expect(pwSource.decide({ id: 1234567, login: 'alice' })).toMatchObject({ allowed: false });
    const ghSource = source({ auth: 'github' });
    expect(await ghSource.reload()).toMatchObject({ ok: false, error: expect.stringMatching(/acl file\.yaml:4:5: login: and password: are for auth: password/) });
    write(SPEC_EXAMPLE);
    expect(await pwSource.reload()).toMatchObject({ ok: false, error: expect.stringMatching(/:4:5: github: is for auth: github/) });
    // the error and the log never carry a hash
    write(PW_EXAMPLE.replace('role: admin', 'role: root'));
    const lines: string[] = [];
    const logged = createAclSource({ path: file, config: testConfig({ aclPath: file, auth: 'password' }), clock: manualTimers().clock, log: (l) => lines.push(l), timers: manualTimers() });
    const bad = await logged.reload();
    expect(bad.ok).toBe(false);
    for (const l of [...lines, bad.ok ? '' : bad.error]) {
      expect(l).not.toContain(H1.split('$')[5]);
      expect(l).not.toContain(H2.split('$')[4]);
    }
    for (const s of [pwSource, ghSource, logged]) s.close();
  });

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

  it('auth: password: a file readable by others is invalid (its hashes could be guessed offline by any local account); auth: github does not mind', async () => {
    const pw = source({ auth: 'password' });
    for (const mode of [0o644, 0o604, 0o444]) {
      write(PW_EXAMPLE, mode);
      expect(await pw.reload(), mode.toString(8)).toMatchObject({ ok: false, error: expect.stringMatching(/readable by others; a password file must not be \(chmod 0640\)/) });
      expect(await readAclFile(file, true, 'password'), mode.toString(8)).toMatchObject({ ok: false, error: expect.stringMatching(/readable by others/) });
    }
    for (const mode of [0o640, 0o600, 0o400]) {
      write(PW_EXAMPLE, mode);
      expect((await pw.reload()).ok, mode.toString(8)).toBe(true);
    }
    write(SPEC_EXAMPLE, 0o644);
    const gh = source({ auth: 'github' });
    expect((await gh.reload()).ok).toBe(true);
    expect((await readAclFile(file, true)).ok).toBe(true);
    pw.close();
    gh.close();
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
    expect(load).toMatchObject({ ok: false, error: `${file}:4:5: unknown key "quota" (allowed: github, id, role, publish, ai_daily_usd, quota_gb, cpus, memory_gb, pids, max_projects, max_running_projects, net_down_mbit, net_up_mbit)` });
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

  it('a users revoke marker is a standing denial wherever the ACL is decided, until that user’s own entry changes — never by an edit of anyone else’s (D5, finding #12)', async () => {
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
    // applied against skmp's entry: denied while that entry stays the same …
    const entry = aclEntryFingerprint(first.ok ? first.acl : { version: 1, users: [] }, skmp);
    s.setRevocations(new Map([[skmp.id, { handled: true, aclSha256: first.sha256!, entry }]]));
    expect(s.decide(skmp)).toMatchObject({ allowed: false });
    // … also while the file cannot be read, or is invalid (no entry to compare)
    fs.rmSync(file);
    await s.reload();
    expect(s.decide(skmp)).toMatchObject({ allowed: false });
    write('version: 1\nusers: [\n');
    await s.reload();
    expect(s.decide(skmp)).toMatchObject({ allowed: false });
    // … whatever else changes: a new user, someone else's limits, comments, the order of keys
    for (const other of [
      SPEC_EXAMPLE + '  - github: newcomer\n',
      SPEC_EXAMPLE.replace('memory_gb: 8', 'memory_gb: 4'),
      '# reviewed\n' + SPEC_EXAMPLE.replace('    id: 1234567          # numeric GitHub id; required for admins, recommended for everyone\n    role: admin          # admin | user (default user)', '    role: admin\n    id: 1234567'),
    ]) {
      write(other);
      const l = await s.reload();
      expect(l.ok).toBe(true);
      expect(s.decide(skmp), other).toMatchObject({ allowed: false });
      expect(s.decide(skmp, l), other).toMatchObject({ allowed: false });
    }
    // a handled marker without the entry (applied before an ACL could be read) stands until the sweep records it
    s.setRevocations(new Map([[skmp.id, { handled: true, aclSha256: 'something else' }]]));
    expect(s.decide(skmp)).toMatchObject({ allowed: false });
    s.setRevocations(new Map([[skmp.id, { handled: true, aclSha256: first.sha256!, entry }]]));
    // … and lifted by a change of skmp's own entry
    write(SPEC_EXAMPLE.replace('    role: admin          # admin | user (default user)', '    role: admin\n    quota_gb: 50'));
    const changed = await s.reload();
    expect(s.decide(skmp)).toMatchObject({ allowed: true, role: 'admin' });
    expect(s.decide(skmp, changed)).toMatchObject({ allowed: true });
    expect(s.decide(skmp, first)).toMatchObject({ allowed: false });
    s.setRevocations(new Map());
    expect(s.decide(skmp, first)).toMatchObject({ allowed: true });
    s.close();
  });

  it('a revoke of a password user stands through another user’s acl passwd, and goes with a change of their own entry', async () => {
    write(PW_EXAMPLE);
    const s = source({ auth: 'password' });
    const first = await s.reload();
    const alice = { id: PASSWORD_ID_BASE + 1, login: 'alice' };
    s.setRevocations(new Map([[alice.id, { handled: true, aclSha256: first.sha256!, entry: aclEntryFingerprint(first.ok ? first.acl : { version: 1, users: [] }, alice) }]]));
    expect(s.decide(alice)).toMatchObject({ allowed: false });
    write(PW_EXAMPLE.replace(H2, hashPasswordSync('bob-new-password', { n: 16384 })) + '  - login: carol\n');
    await s.reload();
    expect(s.decide(alice)).toMatchObject({ allowed: false });
    expect(s.decide({ id: PASSWORD_ID_BASE + 2, login: 'bob' })).toMatchObject({ allowed: true });
    // a new password for alice is her own entry changing
    write(PW_EXAMPLE.replace(H1, hashPasswordSync('alice-new-password', { n: 16384 })));
    await s.reload();
    expect(s.decide(alice)).toMatchObject({ allowed: true });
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

  it('coalesces concurrent reloads: one read at a time, and every caller that came during it shares the next read, made after its call (a burst costs ≤ 2 reads)', async () => {
    write(SPEC_EXAMPLE);
    let reads = 0;
    const held: (() => void)[] = [];
    let hold = true;
    const timers = manualTimers();
    const s = createAclSource({
      path: file,
      config: testConfig({ aclPath: file, insecureDev: true }),
      clock: timers.clock,
      log: () => undefined,
      timers,
      readFile: async (p, dev) => {
        reads++;
        if (hold) await new Promise<void>((r) => held.push(r));
        return readAclFile(p, dev);
      },
    });
    const first = s.reload();
    for (let i = 0; i < 100 && held.length === 0; i++) await new Promise((r) => setImmediate(r));
    expect(held).toHaveLength(1);
    // while that read runs: an edit, then a burst of 1000 sign-in attempts
    write('version: 1\nusers: []\n');
    const burst = Array.from({ length: 1000 }, () => s.reload());
    await new Promise((r) => setImmediate(r));
    expect(reads).toBe(1);
    hold = false;
    held.shift()!();
    const loads = await Promise.all(burst);
    await first;
    expect(reads).toBe(2);
    // every caller of the burst sees the edit (a read that started after its call), all the same load
    expect(new Set(loads).size).toBe(1);
    expect(loads[0]).toMatchObject({ ok: true, acl: { users: [] } });
    expect(s.current()).toBe(loads[0]);
    // a later call reads again
    await s.reload();
    expect(reads).toBe(3);
    s.close();
  });

  it('loadedAt is when the read finished: a session made at or after it was made knowing this load (revoke.ts: a changed password)', async () => {
    write(PW_EXAMPLE);
    const timers = manualTimers();
    const s = createAclSource({
      path: file,
      config: testConfig({ aclPath: file, insecureDev: true, auth: 'password' }),
      clock: timers.clock,
      log: () => undefined,
      timers,
      readFile: async (p, dev, kind) => {
        const r = await readAclFile(p, dev, kind);
        timers.clock.set(timers.clock.now() + 250);
        return r;
      },
    });
    const before = timers.clock.now();
    expect((await s.reload()).loadedAt).toBe(before + 250);
    s.close();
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

describe('project archives (spec §13.9, §13.15): site-wide limits, never ACL keys', () => {
  it('an ACL entry with max_zip_upload_mb or download_gb_per_day is invalid (not an override)', () => {
    expect(bad('version: 1\nusers:\n  - github: a\n    download_gb_per_day: 20\n').error).toMatch(/^4:5: unknown key "download_gb_per_day"/);
    expect(bad('version: 1\nusers:\n  - github: a\n    max_zip_upload_mb: 50\n').error).toMatch(/^4:5: unknown key "max_zip_upload_mb"/);
  });

  it('zipLimits publishes both from cloud.yaml (bytes), the defaults when absent', () => {
    expect(zipLimits(config)).toEqual({ maxZipUploadBytes: 95 * MIB, downloadBytesPerDay: 10e9 });
    expect(zipLimits({ limits: { ...config.limits, maxZipUploadMb: 20, downloadGbPerDay: 1 } })).toEqual({ maxZipUploadBytes: 20 * MIB, downloadBytesPerDay: 1e9 });
  });

  it('effectiveLimits leaves them out: the decision goes to wsd, whose ensure_workspace takes exactly its own keys', () => {
    const c = { ...config, limits: { ...config.limits, maxZipUploadMb: 20, downloadGbPerDay: 1 } };
    const limits = effectiveLimits(c, {});
    expect(limits).not.toHaveProperty('maxZipUploadBytes');
    expect(limits).not.toHaveProperty('downloadBytesPerDay');
    const line = JSON.stringify({ verb: 'ensure_workspace', user: 7, seq: 1, login: 'a', limits: { ...limits, tmpBytes: 1024 * 1024 }, version: '0.7.0-dev' });
    expect(parseWsdRequest(line)).toMatchObject({ ok: true });
    // what the gateway must never do: hand them to wsd
    const wrong = JSON.stringify({ verb: 'ensure_workspace', user: 7, seq: 1, login: 'a', limits: { ...limits, ...zipLimits(c), tmpBytes: 1024 * 1024 }, version: '0.7.0-dev' });
    expect(parseWsdRequest(wrong)).toMatchObject({ ok: false });
  });
});

describe('ai_daily_usd of both entry kinds (spec §13.3; §13.17 halugraph AI)', () => {
  const ghText = (lines: string) => `version: 1\nusers:\n  - github: alice\n    id: 7\n${lines}  - github: bob\n`;
  const pwText = (lines: string) => `version: 1\nusers:\n  - login: alice\n    password: ${H1}\n${lines}  - login: bob\n`;
  const acl = (r: ReturnType<typeof parseAcl>) => {
    if (!r.ok) throw new Error(r.error);
    return r.acl;
  };
  const GH_ALICE = { id: 7, login: 'alice' };
  const PW_ALICE = { id: PASSWORD_ID_BASE + 1, login: 'alice' };

  it('reads it as written for both kinds — US dollars a day (cents at most) or default; absent stays absent', () => {
    for (const [v, usd] of [
      ['0', 0],
      ['7.5', 7.5],
      ['5', 5],
      ['0.01', 0.01],
      ['999.99', 999.99],
      ['1000', 1000],
      ['-0', 0],
      ['1e2', 100],
      ['default', 'default'],
      ['"default"', 'default'],
    ] as const) {
      for (const r of [parseAcl(ghText(`    ai_daily_usd: ${v}\n`), MAX), parseAcl(pwText(`    ai_daily_usd: ${v}\n`), MAX, 'password')]) {
        const [alice, bob] = acl(r).users;
        // toBe: Object.is, so a -0 would show
        expect(alice.aiDailyUsd, v).toBe(usd);
        expect('aiDailyUsd' in bob, v).toBe(false);
      }
    }
    expect(acl(parseAcl(ghText('    ai_daily_usd: 7.5\n    publish: true\n'), MAX)).users).toEqual([
      { github: 'alice', id: 7, role: 'user', overrides: {}, publish: true, aiDailyUsd: 7.5 },
      { github: 'bob', role: 'user', overrides: {} },
    ]);
    expect(acl(parseAcl(pwText('    ai_daily_usd: default\n    role: admin\n'), MAX, 'password')).users[0]).toEqual({ login: 'alice', password: H1, role: 'admin', overrides: {}, aiDailyUsd: 'default' });
  });

  it('refuses anything else, with line:column — a text, out of range, more than cents, a boolean, another case of default', () => {
    const NOT = 'ai_daily_usd must be a number of US dollars a day (0 to 1000, at most 2 decimals) or default';
    for (const [v, message] of [
      ['"5"', NOT],
      ["'7.5'", NOT],
      ['true', NOT],
      ['Default', NOT],
      ['DEFAULT', NOT],
      ['null', NOT],
      ['', NOT],
      ['[5]', NOT],
      ['{a: 1}', NOT],
      ['.inf', NOT],
      ['.nan', NOT],
      ['-1', 'ai_daily_usd must be between 0 and 1000 (US dollars a day); it is -1'],
      ['-0.01', 'ai_daily_usd must be between 0 and 1000 (US dollars a day); it is -0.01'],
      ['1001', 'ai_daily_usd must be between 0 and 1000 (US dollars a day); it is 1001'],
      ['1000.01', 'ai_daily_usd must be between 0 and 1000 (US dollars a day); it is 1000.01'],
      ['1.234', 'ai_daily_usd must have at most 2 decimals (cents); it is 1.234'],
      ['0.001', 'ai_daily_usd must have at most 2 decimals (cents); it is 0.001'],
    ] as const) {
      expect(bad(ghText(`    ai_daily_usd: ${v}\n`)).error, v).toMatch(new RegExp(`^5:(5|19): ${message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
      expect(badPw(pwText(`    ai_daily_usd: ${v}\n`)).error, v).toMatch(new RegExp(`^5:(5|19): ${message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
    }
    // the value's position
    expect(bad(ghText('    ai_daily_usd: "5"\n')).error).toBe(`5:19: ${NOT}`);
    // a typo of the key names the allowed keys, ai_daily_usd among them (both kinds)
    expect(bad(ghText('    ai_daily_usd_: 5\n')).error).toMatch(/unknown key "ai_daily_usd_" \(allowed: github, id, role, publish, ai_daily_usd, quota_gb, /);
    // (a key right below a password line is not quoted: the line may continue the hash)
    expect(badPw('version: 1\nusers:\n  - login: a\n    ai_dailyusd: 5\n').error).toMatch(/^4:5: unknown key "ai_dailyusd" \(allowed: login, password, role, publish, ai_daily_usd, quota_gb, /);
  });

  it('the other kind keeps its own words: ai_daily_usd is no reason to accept a login: in a GitHub ACL or a github: in a password file', () => {
    expect(bad('version: 1\nusers:\n  - github: a\n    ai_daily_usd: 5\n    login: a\n').error).toMatch(/^5:5: login: and password: are for auth: password/);
    expect(badPw('version: 1\nusers:\n  - login: a\n    ai_daily_usd: 5\n    github: a\n').error).toMatch(/^5:5: github: is for auth: github/);
    expect(badPw('version: 1\nusers:\n  - login: a\n    ai_daily_usd: 5\n    id: 5\n').error).toMatch(/^5:5: id: is for GitHub users/);
  });

  it('a seeded range of amounts: whole cents parse to exactly that many micro-USD in the decision; more decimals never parse', () => {
    const SEED = 5_2_2026;
    const rng = makeRng(SEED);
    for (let i = 0; i < 300; i++) {
      const cents = rng.int(100_001);
      const text = (cents / 100).toFixed(2);
      const a = acl(parseAcl(ghText(`    ai_daily_usd: ${text}\n`), MAX));
      expect(decideAcl(a, GH_ALICE, config), `seed ${SEED} round ${i}: ${text}`).toMatchObject({ allowed: true, aiDailyMicroUsd: cents * 10_000 });
      const thousandths = (cents * 10 + 1 + rng.int(9)) / 1000;
      if (thousandths <= 1000) expect(parseAcl(ghText(`    ai_daily_usd: ${thousandths.toFixed(3)}\n`), MAX).ok, `seed ${SEED} round ${i}: ${thousandths}`).toBe(false);
    }
  });

  it("decideAcl carries it in micro-USD (or default) only when written; a refusal never does", () => {
    const a = acl(parseAcl('version: 1\nusers:\n  - github: alice\n    id: 7\n    ai_daily_usd: 7.5\n  - github: bob\n    ai_daily_usd: 0\n  - github: carol\n    ai_daily_usd: default\n  - github: dave\n', MAX));
    expect(decideAcl(a, GH_ALICE, config)).toEqual({ allowed: true, role: 'user', limits: effectiveLimits(config, {}), aiDailyMicroUsd: 7_500_000 });
    expect(decideAcl(a, { id: 8, login: 'bob' }, config)).toEqual({ allowed: true, role: 'user', limits: effectiveLimits(config, {}), aiDailyMicroUsd: 0 });
    expect(decideAcl(a, { id: 9, login: 'carol' }, config)).toEqual({ allowed: true, role: 'user', limits: effectiveLimits(config, {}), aiDailyMicroUsd: 'default' });
    const dave = decideAcl(a, { id: 10, login: 'dave' }, config);
    expect(dave).toEqual({ allowed: true, role: 'user', limits: effectiveLimits(config, {}) });
    expect('aiDailyMicroUsd' in dave).toBe(false);
    const mismatch = decideAcl(a, { id: 99, login: 'alice' }, config);
    expect(mismatch).toEqual({ allowed: false, code: 'cloud-acl-id-mismatch', reason: expect.any(String) });
    expect('aiDailyMicroUsd' in mismatch).toBe(false);
    // a budget, not a limit: never in the limits that go to wsd
    expect(Object.keys((decideAcl(a, GH_ALICE, config) as { limits: object }).limits)).not.toContain('aiDailyMicroUsd');
    const p = acl(parseAcl(pwText('    ai_daily_usd: 1000\n'), MAX, 'password'));
    expect(decideAcl(p, PW_ALICE, config)).toMatchObject({ allowed: true, aiDailyMicroUsd: 1_000_000_000 });
  });

  it('never part of the fingerprint (a budget, not access): an entry with it hashes like the same entry without it, whatever the amount (both kinds)', () => {
    const before = (canonical: unknown[]) => createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
    const gh0 = aclEntryFingerprint(acl(parseAcl(ghText(''), MAX)), GH_ALICE);
    const pw0 = aclEntryFingerprint(acl(parseAcl(pwText(''), MAX, 'password')), PW_ALICE);
    // the canonical form of the releases before it
    expect(gh0).toBe(before(['alice', null, 7, null, 'user', []]));
    expect(pw0).toBe(before([null, 'alice', null, H1, 'user', []]));
    for (const v of ['0', '7.5', '1000', 'default']) {
      expect(aclEntryFingerprint(acl(parseAcl(ghText(`    ai_daily_usd: ${v}\n`), MAX)), GH_ALICE), v).toBe(gh0);
      expect(aclEntryFingerprint(acl(parseAcl(pwText(`    ai_daily_usd: ${v}\n`), MAX, 'password')), PW_ALICE), v).toBe(pw0);
    }
    // with the publish key too: only publish changes it
    const withPublish = aclEntryFingerprint(acl(parseAcl(ghText('    publish: true\n'), MAX)), GH_ALICE);
    expect(aclEntryFingerprint(acl(parseAcl(ghText('    publish: true\n    ai_daily_usd: 3\n'), MAX)), GH_ALICE)).toBe(withPublish);
  });

  it('a standing users revoke stays when ai_daily_usd is added, changed or removed — and goes with a real change of the entry', () => {
    const load = (text: string, kind: 'github' | 'password' = 'github'): AclLoad => ({ ok: true, acl: acl(parseAcl(text, MAX, kind)), sha256: 'sha', loadedAt: 0 });
    for (const [who, text, kind] of [
      [GH_ALICE, ghText, 'github'],
      [PW_ALICE, pwText, 'password'],
    ] as const) {
      const applied = { handled: true, aclSha256: 'sha', entry: entryFingerprintIn(load(text(''), kind), who) };
      for (const lines of ['    ai_daily_usd: 5\n', '    ai_daily_usd: 0\n', '    ai_daily_usd: default\n', '']) {
        expect(revocationStands(applied, entryFingerprintIn(load(text(lines), kind), who)), `${kind} ${lines}`).toBe(true);
      }
      // a change of what the entry says (a role) lifts it, as before
      expect(revocationStands(applied, entryFingerprintIn(load(text('    role: admin\n    ai_daily_usd: 5\n'), kind), who))).toBe(false);
    }
  });

  it.skipIf(process.platform === 'win32')('the ACL source decides with it, and a revoke applied before ai_daily_usd was added still denies (POSIX file owner: cloud mode is Linux-only, spec §13)', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-acl-ai ü-'));
    try {
      const file = path.join(dir, 'acl.yaml');
      const write = (text: string) => {
        fs.writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
        fs.renameSync(`${file}.tmp`, file);
      };
      write('version: 1\nusers:\n  - github: alice\n    id: 7\n  - github: bob\n    ai_daily_usd: 2.5\n');
      const src = createAclSource({ path: file, config: { ...config, aclPath: file, insecureDev: true }, clock: { now: () => 1 }, log: () => undefined, timers: manualTimers() });
      try {
        const first = await src.reload();
        expect(src.decide({ id: 8, login: 'bob' })).toMatchObject({ allowed: true, aiDailyMicroUsd: 2_500_000 });
        src.setRevocations(new Map([[7, { handled: true, aclSha256: first.sha256!, entry: entryFingerprintIn(first, GH_ALICE) }]]));
        expect(src.decide(GH_ALICE)).toMatchObject({ allowed: false, code: 'cloud-acl-denied' });
        // the operator gives alice a budget: the revoke stands (a budget is not access)
        write('version: 1\nusers:\n  - github: alice\n    id: 7\n    ai_daily_usd: default\n  - github: bob\n    ai_daily_usd: 2.5\n');
        const second = await src.reload();
        expect(second.ok).toBe(true);
        expect(src.decide(GH_ALICE)).toMatchObject({ allowed: false, code: 'cloud-acl-denied' });
        expect(src.decide(GH_ALICE, second)).toMatchObject({ allowed: false, code: 'cloud-acl-denied' });
      } finally {
        src.close();
      }
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
