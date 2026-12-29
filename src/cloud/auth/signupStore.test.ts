import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cdKeyProblem } from '../../shared/cdKey';
import { makeRng } from '../../shared/testHelpers';
import { removeTree, spawnNodeWatched } from '../../server/testSpawn';
import { withFileLock } from './files';
import {
  blockAccount, commitSignup, countKeys, createAccountsReader, deleteAccount, emptySignup, findAccount, findDeleted, findKey, hashCdKey, isBatchId, isNote, keyState,
  newCdKey, nextBatchId, parseSignup, readSignup, retireAccount, revokeKeys, setPassword, signupFile, signupLockFile, signupPrevFile, SIGNUP_MAX_BYTES, SignupStoreError, updateSignup,
  type SignupCommitRequest, type SignupData, type SignupWriteStep,
} from './signupStore';
import { edit, hashOf, seedAccount, seedKeys, T0 } from './testSignup';

const LINUX_ONLY = process.platform === 'win32';

let dataDir: string;
let HASH: string;
beforeEach(async () => {
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg signup é-'));
  HASH = await hashOf('a long password');
});
afterEach(() => removeTree(dataDir));

const read = async () => {
  const r = await readSignup(dataDir);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};
const sample = (): SignupData => ({
  schema: 1,
  revision: 3,
  batches: [{ id: 'friends-1', note: 'friends', createdAt: T0, expiresAt: T0, keys: [{ n: 1, sha256: 'a'.repeat(64), used: { login: 'bob', at: T0 } }, { n: 2, sha256: 'b'.repeat(64), revokedAt: T0 }] }],
  accounts: [{ login: 'bob', password: HASH, createdAt: T0, batch: 'friends-1', key: 1, quotaGb: 5, blockedAt: T0 }],
  deleted: [{ login: 'gone', deletedAt: T0, quotaGb: 5, retiredAt: T0 }],
});

describe('the format of signup.json (strict)', () => {
  it('reads back what it was given', () => {
    expect(parseSignup(JSON.stringify(sample()))).toEqual({ ok: true, data: sample() });
  });

  it('refuses anything it does not know, naming the place and never a value', () => {
    const cases: [string, (d: any) => void][] = [
      ['unknown top field', (d) => (d.extra = 'SECRETVALUE')],
      ['unknown account field', (d) => (d.accounts[0].role = 'SECRETVALUE')],
      ['unknown key field', (d) => (d.batches[0].keys[0].plain = 'SECRETVALUE')],
      ['missing field', (d) => delete d.accounts[0].quotaGb],
      ['revision', (d) => (d.revision = 1.5)],
      ['login form', (d) => (d.accounts[0].login = 'SECRETVALUE')],
      ['login twice', (d) => d.accounts.push({ ...d.accounts[0] })],
      ['login also deleted', (d) => (d.deleted[0].login = 'bob')],
      ['key twice', (d) => (d.batches[0].keys[1].sha256 = 'a'.repeat(64))],
      ['number twice', (d) => (d.batches[0].keys[1].n = 1)],
      ['batch twice', (d) => d.batches.push({ ...d.batches[0], keys: [] })],
      ['time', (d) => (d.accounts[0].createdAt = 'SECRETVALUE')],
      ['no real time', (d) => (d.accounts[0].createdAt = '2026-13-01T00:00:00.000Z')],
      ['hash', (d) => (d.accounts[0].password = 'SECRETVALUE')],
      ['quota', (d) => (d.accounts[0].quotaGb = 0)],
      ['note', (d) => (d.batches[0].note = 'a\nSECRETVALUE')],
      ['list', (d) => (d.accounts = {})],
    ];
    for (const [name, change] of cases) {
      const d = sample();
      change(d);
      const r = parseSignup(JSON.stringify(d));
      expect(r.ok, name).toBe(false);
      if (!r.ok) expect(r.error, name).toMatch(/^damaged: /);
      if (!r.ok) expect(r.error, name).not.toContain('SECRETVALUE');
    }
    for (const text of ['', '{', 'null', '[]', '"x"', '{}']) expect(parseSignup(text).ok, text).toBe(false);
    expect(parseSignup(JSON.stringify({ ...sample(), schema: 2 }))).toEqual({ ok: false, error: 'written by a newer halugraph (schema 2); this one reads schema 1' });
  });

  it('notes and batch names', () => {
    for (const ok of ['friends', 'Ωmega friends', 'x'.repeat(80)]) expect(isNote(ok), ok).toBe(true);
    for (const bad of ['', '  ', 'x'.repeat(81), 'a\nb', 'a\u202eb', 3]) expect(isNote(bad), String(bad)).toBe(false);
    expect(nextBatchId(emptySignup(), 'friends')).toBe('friends-1');
    expect(nextBatchId(sample(), 'Friends!')).toBe('friends-2');
    expect(nextBatchId(sample(), 'friends-1')).toBe('friends-1-1');
    for (const note of ['日本', '---', 'x'.repeat(80), 'É t é']) expect(isBatchId(nextBatchId(emptySignup(), note)), note).toBe(true);
  });
});

describe('reading', () => {
  it('no file: no keys, no accounts, revision 0', async () => {
    expect(await readSignup(dataDir)).toMatchObject({ ok: true, data: emptySignup(), bytes: null });
  });

  it('a link, a folder, bytes that are not text and a file that is too large are named, not read', async () => {
    if (LINUX_ONLY) return; // O_NOFOLLOW does not exist on Windows; cloud mode is Linux-only (spec §13)
    const file = signupFile(dataDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const other = path.join(dataDir, 'other.json');
    fs.writeFileSync(other, JSON.stringify(sample()));
    fs.symlinkSync(other, file);
    expect(await readSignup(dataDir)).toMatchObject({ ok: false, error: expect.stringContaining('symbolic link') });
    fs.unlinkSync(file);
    fs.mkdirSync(file);
    expect(await readSignup(dataDir)).toMatchObject({ ok: false, error: expect.stringContaining('not a regular file') });
    fs.rmdirSync(file);
    fs.writeFileSync(file, Buffer.from([0xff, 0xfe, 0x00]));
    expect(await readSignup(dataDir)).toMatchObject({ ok: false, error: expect.stringContaining('not UTF-8') });
    fs.writeFileSync(file, Buffer.alloc(SIGNUP_MAX_BYTES + 1, 32));
    expect(await readSignup(dataDir)).toMatchObject({ ok: false, error: expect.stringContaining('4 MiB') });
  });

  it('the reader of the ACL source parses again only when the file changed', async () => {
    const reader = createAccountsReader(dataDir);
    const none = await reader.statKey();
    await seedKeys(dataDir, 1);
    expect(await reader.statKey()).not.toBe(none);
    const a = await reader.read();
    expect(await reader.read()).toBe(a);
    await seedAccount(dataDir, 'bob');
    const b = await reader.read();
    expect(b.ok && b.data.accounts.length).toBe(1);
  });
});

describe('writing', () => {
  it('raises the revision, keeps the state before in .prev, both 0600; a change of nothing writes nothing', async () => {
    await seedKeys(dataDir, 1);
    expect(fs.existsSync(signupPrevFile(dataDir))).toBe(false);
    const before = fs.readFileSync(signupFile(dataDir));
    await seedAccount(dataDir, 'bob');
    expect(fs.readFileSync(signupPrevFile(dataDir)).equals(before)).toBe(true);
    expect((await read()).revision).toBe(2);
    if (!LINUX_ONLY) for (const f of [signupFile(dataDir), signupPrevFile(dataDir)]) expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    const now = fs.readFileSync(signupFile(dataDir));
    expect(await updateSignup({ dataDir }, () => 7)).toBe(7);
    expect(fs.readFileSync(signupFile(dataDir)).equals(now)).toBe(true);
    expect(fs.readFileSync(signupPrevFile(dataDir)).equals(before)).toBe(true);
  });

  it('never replaces a damaged file, and refuses a change that would make one', async () => {
    fs.mkdirSync(path.join(dataDir, 'gateway'), { recursive: true });
    fs.writeFileSync(signupFile(dataDir), '{broken');
    await expect(updateSignup({ dataDir }, () => 1)).rejects.toMatchObject({ code: 'damaged' });
    expect(fs.readFileSync(signupFile(dataDir), 'utf8')).toBe('{broken');
    fs.unlinkSync(signupFile(dataDir));
    await seedAccount(dataDir, 'bob');
    const bytes = fs.readFileSync(signupFile(dataDir), 'utf8');
    await expect(edit(dataDir, (d) => void (d.accounts[0].login = 'Not A Login'))).rejects.toMatchObject({ code: 'failed' });
    expect(fs.readFileSync(signupFile(dataDir), 'utf8')).toBe(bytes);
  });

  it('a failure at any step leaves a whole file: the old one until the rename, the new one after', async () => {
    await seedKeys(dataDir, 1);
    for (const step of ['locked', 'read', 'changed', 'prev-saved', 'written'] as SignupWriteStep[]) {
      const before = await read();
      const faults = (s: SignupWriteStep) => {
        if (s === step) throw new Error(`fault at ${step}`);
      };
      await expect(updateSignup({ dataDir, faults }, (d) => void (d.batches[0].note = `note ${step}`)), step).rejects.toThrow(`fault at ${step}`);
      const after = await read();
      if (step === 'written') expect(after.batches[0].note).toBe('note written');
      else expect(after, step).toEqual(before);
      // the lock is free again
      await updateSignup({ dataDir, lockTimeoutMs: 500 }, () => 0);
    }
  });

  it('a lock that is held is `busy`, and an error of the change is its own', async () => {
    await seedKeys(dataDir, 1);
    await withFileLock(signupLockFile(dataDir), async () => {
      const e = await updateSignup({ dataDir, lockTimeoutMs: 60 }, () => 1).catch((x) => x);
      expect(e).toBeInstanceOf(SignupStoreError);
      expect(e.code).toBe('busy');
      await updateSignup({ dataDir, lockTimeoutMs: 60 }, (d) => void (d.batches[0].note = 'too late')).catch(() => undefined);
    });
    // the ones that gave up never ran, also not once the lock was free
    expect(await updateSignup({ dataDir }, (d) => [d.revision, d.batches[0].note])).toEqual([1, 'friends']);
    await expect(updateSignup({ dataDir }, () => Promise.reject(new Error('mine')))).rejects.toThrow('mine');
  });
});

describe('two processes', () => {
  // cloud mode is Linux-only (spec §13): the lock's hard links and pids are POSIX here
  it.skipIf(LINUX_ONLY)('a host command and the gateway writing at once lose nothing', async () => {
    await seedKeys(dataDir, 1);
    const child = spawnNodeWatched(['--import', 'tsx', path.join(import.meta.dirname, 'testSignupWriter.ts'), dataDir, '20']);
    const done = new Promise<number | null>((r) => child.on('close', r));
    for (let i = 0; i < 20; i++) await updateSignup({ dataDir, lockTimeoutMs: 60_000 }, (d) => void d.deleted.push({ login: `mine-${i}`, deletedAt: T0, quotaGb: 5 }));
    expect(await done).toBe(0);
    const d = await read();
    expect(d.deleted).toHaveLength(40);
    expect(d.revision).toBe(41);
  }, 60_000);
});

describe('keys', () => {
  it('a new key is complete and never the same; only its hash is stored', async () => {
    const rng = makeRng(20261229);
    const some = Array.from({ length: 200 }, () => newCdKey((n) => rng.int(n)));
    for (const k of some) expect(cdKeyProblem(k), 'seed 20261229').toBeNull();
    expect(new Set(some).size).toBe(200);
    const [key] = await seedKeys(dataDir, 1);
    const text = fs.readFileSync(signupFile(dataDir), 'utf8');
    expect(text).not.toContain(key);
    expect(text).toContain(hashCdKey(key));
  });

  it('used beats revoked beats expired; the last moment still counts', () => {
    const at = Date.parse(T0);
    const k = { n: 1, sha256: 'a' };
    expect(keyState({ expiresAt: T0 }, k, at)).toBe('unused');
    expect(keyState({ expiresAt: T0 }, k, at + 1)).toBe('expired');
    expect(keyState({ expiresAt: T0 }, { ...k, revokedAt: T0 }, at + 1)).toBe('revoked');
    expect(keyState({}, { ...k, revokedAt: T0, used: { login: 'bob', at: T0 } }, at)).toBe('used');
  });

  it('revoke ends unused keys only, and names the used ones', async () => {
    await seedKeys(dataDir, 4);
    await edit(dataDir, (d) => void (d.batches[0].keys[1].used = { login: 'bob', at: T0 }));
    const r = await updateSignup({ dataDir }, (d) => revokeKeys(d, d.batches[0], [1, 2], T0));
    expect(r).toEqual({ revoked: 1, used: [2] });
    expect(countKeys(await read(), 0)).toEqual({ unused: 2, used: 1, revoked: 1, expired: 0 });
    expect(await updateSignup({ dataDir }, (d) => revokeKeys(d, d.batches[0], null, T0))).toEqual({ revoked: 2, used: [2] });
  });

  it('at most 5000 keys', async () => {
    for (let i = 0; i < 10; i++) await edit(dataDir, (d) => void d.batches.push({ id: `b-${i + 1}`, note: 'b', createdAt: T0, keys: Array.from({ length: 500 }, (_, n) => ({ n: n + 1, sha256: hashCdKey(`${i}:${n}`) })) }));
    await expect(seedKeys(dataDir, 1)).rejects.toMatchObject({ code: 'full' });
  });
});

describe('accounts', () => {
  it('block keeps its first time; only an unblocking password lifts it; delete keeps the login and the quota; retire marks both', async () => {
    await seedAccount(dataDir, 'bob');
    const later = '2026-12-02T00:00:00.000Z';
    await edit(dataDir, (d) => void (blockAccount(d, 'BOB', T0), blockAccount(d, 'bob', later)));
    expect(findAccount(await read(), 'bob')?.blockedAt).toBe(T0);
    expect(await updateSignup({ dataDir }, (d) => setPassword(d, 'bob', HASH, later))).toEqual({ unblocked: false });
    expect(findAccount(await read(), 'bob')?.blockedAt).toBe(T0);
    expect(await updateSignup({ dataDir }, (d) => setPassword(d, 'bob', HASH, later, { unblock: true }))).toEqual({ unblocked: true });
    expect(findAccount(await read(), 'bob')?.blockedAt).toBeUndefined();
    await edit(dataDir, (d) => void deleteAccount(d, 'bob', later, 7));
    expect(findAccount(await read(), 'bob')).toBeNull();
    expect(findDeleted(await read(), 'bob')).toEqual({ login: 'bob', deletedAt: later, quotaGb: 7 });
    expect(await updateSignup({ dataDir }, (d) => retireAccount(d, 'bob', later))).toBe(true);
    expect(findDeleted(await read(), 'bob')?.retiredAt).toBe(later);
    const d = await read();
    expect([blockAccount(d, 'x', T0), deleteAccount(d, 'x', T0), retireAccount(d, 'x', T0), setPassword(d, 'x', HASH, T0)]).toEqual([false, false, false, null]);
  });
});

describe('commitSignup: one key, one account', () => {
  const request = (key: string, login: string, over: Partial<SignupCommitRequest> = {}): SignupCommitRequest => ({
    keySha256: hashCdKey(key), login, password: HASH, quotaGb: 5, now: Date.parse(T0), otherLogins: async () => [], fits: async () => true, audit: async () => undefined, ...over,
  });

  it('uses the key and makes the account in one write', async () => {
    const [key] = await seedKeys(dataDir, 1);
    expect(await commitSignup({ dataDir }, request(key, 'bob'))).toEqual({ ok: true, batch: 'friends-1', key: 1 });
    const d = await read();
    expect(d.revision).toBe(2);
    expect(findKey(d, hashCdKey(key))?.key.used).toEqual({ login: 'bob', at: T0 });
    expect(d.accounts).toEqual([{ login: 'bob', password: HASH, createdAt: T0, batch: 'friends-1', key: 1, quotaGb: 5 }]);
  });

  it('every refusal leaves the file as it was', async () => {
    const [a, b, c] = await seedKeys(dataDir, 3);
    await commitSignup({ dataDir }, request(a, 'bob'));
    await edit(dataDir, (d) => void (revokeKeys(d, d.batches[0], [2], T0), blockAccount(d, 'bob', T0), d.deleted.push({ login: 'gone', deletedAt: T0, quotaGb: 5 })));
    const bytes = fs.readFileSync(signupFile(dataDir), 'utf8');
    const refused = async (r: SignupCommitRequest) => {
      const x = await commitSignup({ dataDir }, r);
      return x.ok ? 'ok' : x.code;
    };
    expect(await refused(request(newCdKey(), 'eve'))).toBe('cloud-cdkey-unknown');
    expect(await refused(request(a, 'eve'))).toBe('cloud-cdkey-used');
    expect(await refused(request(b, 'eve'))).toBe('cloud-cdkey-ended');
    expect(await refused(request(c, 'bob'))).toBe('cloud-login-taken');
    expect(await refused(request(c, 'gone'))).toBe('cloud-login-taken');
    expect(await refused(request(c, 'carol', { otherLogins: async () => ['Carol'] }))).toBe('cloud-login-taken');
    expect(await refused(request(c, 'eve', { fits: async () => false }))).toBe('cloud-store-full');
    await expect(commitSignup({ dataDir }, request(c, 'eve', { audit: () => Promise.reject(new Error('no audit')) }))).rejects.toThrow('no audit');
    expect(fs.readFileSync(signupFile(dataDir), 'utf8')).toBe(bytes);
  });

  it('50 uses of one key at once make one account', async () => {
    const [key] = await seedKeys(dataDir, 1);
    const all = await Promise.all(Array.from({ length: 50 }, (_, i) => commitSignup({ dataDir, lockTimeoutMs: 60_000 }, request(key, `user-${i}x`))));
    expect(all.filter((r) => r.ok)).toHaveLength(1);
    expect(all.filter((r) => !r.ok && r.code === 'cloud-cdkey-used')).toHaveLength(49);
    expect((await read()).accounts).toHaveLength(1);
  }, 60_000);
});
