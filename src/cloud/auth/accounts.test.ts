/** The accounts made with a CD-Key inside the ACL (spec §13.3): the merge, the store budget, blocks through a rollback, a damaged file. */
import fs from 'node:fs';
import path from 'node:path';
import type { Acl, SignupView, UserProfile, WorkspaceManager } from '../contracts';
import { signupConfig } from '../config';
import { aclEntryFingerprint, createAclSource, decideAcl, entryFingerprintIn, mergeAccounts, parseAcl, withAccounts } from './acl';
import { allocatedBytes, everyProfile, firstLoginFits } from './allocation';
import { hashPasswordSync, PASSWORD_ID_BASE } from './passwords';
import { readRevocation, requestRevocation, startRevocation } from './revoke';
import { blockAccount, createAccountsReader, deleteAccount, retireAccount, setPassword, signupFile, signupPrevFile } from './signupStore';
import { startAuthGateway, type AuthGateway } from './testAuthGateway';
import { testConfig } from './testConfig';
import { edit, hashOf, seedAccount, seedKeys, T0 } from './testSignup';
import { manualTimers } from './testTimers';

const LINUX_ONLY = process.platform === 'win32';
const GIB = 1024 ** 3;
const FAST = { n: 16384, r: 8, p: 1 };
const HA = hashPasswordSync('the ACL password', FAST);
const HB = hashPasswordSync('the account password', FAST);
const signup = signupConfig({ publish: true, aiDailyUsd: 1 });
const config = testConfig({ auth: 'password', signup });
const ID = PASSWORD_ID_BASE;
const acl = (users: string): Acl => {
  const r = parseAcl(`version: 1\nusers:${users === '' ? ' []' : `\n${users}`}\n`, config.limitsMax, 'password');
  if (!r.ok) throw new Error(r.error);
  return r.acl;
};
const view = (over: Partial<SignupView['accounts'][number]> = {}, deleted: SignupView['deleted'] = []) => ({ accounts: [{ login: 'bob', password: HB, quotaGb: 5, blocked: false, retired: false, ...over }], deleted });
const bobIn = (a: Acl) => a.users.filter((u) => u.login === 'bob');
const decide = (a: Acl, login = 'bob') => decideAcl(a, { id: ID + 1, login }, config);

describe('the merge, row by row (spec §13.3)', () => {
  it('no entry: the account with the limits of signup:', () => {
    const m = mergeAccounts(acl(''), view(), signup);
    expect(m.users).toEqual([{ login: 'bob', password: HB, role: 'user', overrides: { quotaGb: 5 }, publish: true, aiDailyUsd: 1, source: 'signup' }]);
    expect(decide(m)).toMatchObject({ allowed: true, role: 'user', limits: { quotaBytes: 5 * GIB } });
  });

  it('blocked or deleted: no entry, also when acl.yaml lists the login without a password', () => {
    for (const file of ['', '  - login: bob', '  - login: bob\n    role: admin']) {
      expect(bobIn(mergeAccounts(acl(file), view({ blocked: true }), signup)), file).toEqual([]);
      expect(bobIn(mergeAccounts(acl(file), { accounts: [], deleted: [{ login: 'bob' }] }, signup)), file).toEqual([]);
    }
  });

  it('an entry with a password is alone in force: also blocked, deleted, or an admin', () => {
    for (const extra of ['', '\n    role: admin']) {
      const file = acl(`  - login: bob\n    password: ${HA}${extra}`);
      for (const v of [view(), view({ blocked: true }), { accounts: [], deleted: [{ login: 'bob' }] }]) expect(mergeAccounts(file, v, signup)).toEqual(file);
    }
  });

  it('an entry without a password: field by field, the entry before signup:', () => {
    const only = decide(mergeAccounts(acl('  - login: bob\n    publish: false'), view(), signup));
    expect(only).toMatchObject({ allowed: true, publish: false, limits: { quotaBytes: 5 * GIB } });
    expect(bobIn(mergeAccounts(acl('  - login: bob\n    publish: false'), view(), signup))[0]).toMatchObject({ publish: false, aiDailyUsd: 1, overrides: { quotaGb: 5 } });
    const [more] = bobIn(mergeAccounts(acl('  - login: bob\n    quota_gb: 20\n    ai_daily_usd: 0.5'), view(), signup));
    expect(more).toMatchObject({ password: HB, overrides: { quotaGb: 20 }, publish: true, aiDailyUsd: 0.5, source: 'signup' });
  });

  it('an admin entry without a password never becomes one through an account', () => {
    const m = mergeAccounts(acl('  - login: bob\n    role: admin'), view(), signup);
    expect(m.users.some((u) => u.role === 'admin' || u.password !== undefined)).toBe(false);
    expect(decide(m).allowed).toBe(false);
  });

  it('others are untouched, and without signup: nothing is merged', () => {
    const file = acl(`  - login: alice\n    password: ${HA}\n  - login: carol`);
    expect(mergeAccounts(file, { accounts: [], deleted: [] }, signup)).toEqual(file);
    const load = { ok: true as const, acl: file, sha256: 'x', loadedAt: 0 };
    expect(withAccounts(load, null, { revision: 1, view: view() }, 'broken')).toBe(load);
  });

  it('the fingerprint of an account is its login and hash: a changed quota or signup: does not lift a revoke, a new password does', () => {
    const fp = (s = signup, v = view()) => aclEntryFingerprint(mergeAccounts(acl(''), v, s), { id: ID + 1, login: 'bob' });
    expect(fp({ ...signup, limits: { quotaGb: 9 }, publish: false, aiDailyUsd: 0 })).toBe(fp());
    expect(fp(signup, view({ password: HA }))).not.toBe(fp());
  });

  it('accounts that could never be read: the fingerprint is unknown, except for a login with a password in acl.yaml', () => {
    const load = withAccounts({ ok: true, acl: acl(`  - login: alice\n    password: ${HA}`), sha256: 'x', loadedAt: 0 }, signup, null, 'broken');
    expect(entryFingerprintIn(load, { id: ID + 1, login: 'bob' })).toBeUndefined();
    expect(entryFingerprintIn(load, { id: ID + 2, login: 'alice' })).toEqual(expect.any(String));
  });
});

describe('an entry without a password never admits a session while an account may be what it stands for (spec §13.3)', () => {
  const file = acl(`  - login: alice\n    password: ${HA}\n  - login: bob\n    role: admin\n  - login: carol`);
  const load = { ok: true as const, acl: file, sha256: 'x', loadedAt: 0 };
  const logins = (l: ReturnType<typeof withAccounts>) => (l.ok ? l.acl.users.map((u) => u.login) : []);

  it('accounts that could never be read: only the entries with a password count', () => {
    const l = withAccounts(load, signup, null, 'broken');
    expect(logins(l)).toEqual(['alice']);
    expect(l).toMatchObject({ file, accountsUnknown: true });
    expect(logins(withAccounts(load, null, null, 'broken'))).toEqual(['alice', 'carol']);
  });

  it('without signup: an admin entry of a login that signed up counts for nobody; everything else is as written', () => {
    for (const v of [view(), view({ blocked: true }), { accounts: [], deleted: [{ login: 'bob', quotaGb: 5, retired: false }] }]) {
      const l = withAccounts(load, null, { revision: 1, view: v });
      expect(logins(l)).toEqual(['alice', 'carol']);
      expect(l).toMatchObject({ file });
      expect(l).not.toHaveProperty('accountsRevision');
    }
    expect(withAccounts(load, null, { revision: 0, view: { accounts: [], deleted: [] } })).toBe(load);
  });
});

describe('what an account counts in the store budget (spec §13.5)', () => {
  const profile = (id: number, login: string): UserProfile => ({ schema: 1, id, login, seq: 1, createdAt: '', lastLoginAt: '', projects: {} });
  const BOB = profile(ID + 1, 'bob');
  const count = (v: Omit<SignupView, 'file'>, profiles: UserProfile[], o: { file?: Acl; off?: boolean } = {}) => {
    const c = o.off ? { ...config, signup: null } : config;
    const file = o.file ?? acl('');
    return allocatedBytes(c, c.signup ? mergeAccounts(file, v, signup) : file, profiles, { file, ...v }) / GIB;
  };

  it('counts once, with or without a profile; retired 0; deleted and blocked keep their quota', () => {
    expect(count(view(), [BOB])).toBe(5);
    expect(count(view(), [])).toBe(5);
    expect(count(view({ blocked: true }), [BOB])).toBe(5);
    expect(count(view({ blocked: true, retired: true }), [BOB])).toBe(0);
    expect(count(view({ blocked: true }), [BOB], { file: acl('  - login: bob\n    quota_gb: 20') })).toBe(20);
    const gone = (retired: boolean) => ({ accounts: [], deleted: [{ login: 'bob', quotaGb: 7, retired }] });
    expect(count(gone(false), [BOB])).toBe(7);
    expect(count(gone(true), [BOB])).toBe(0);
    expect(count(gone(false), [])).toBe(0); // never signed in: no image, and no place kept
  });

  it('without signup: an account still counts what it was made with; a user removed from acl.yaml counts limits.quota_gb', () => {
    expect(count(view(), [BOB], { off: true })).toBe(5);
    expect(count(view(), [profile(ID + 2, 'removed')], { off: true })).toBe(50 + 5);
    expect(count({ accounts: [], deleted: [] }, [profile(3, 'bob')])).toBe(50);
  });

  it('a retired login that signed in again counts again: it has a new image', () => {
    const at = (iso: string) => ({ ...BOB, lastLoginAt: iso });
    const gone = (retiredAt?: string) => ({ accounts: [], deleted: [{ login: 'bob', quotaGb: 7, retired: true, ...(retiredAt ? { retiredAt } : {}) }] });
    expect(count(gone('2026-12-02T10:00:00.000Z'), [at('2026-12-01T10:00:00.000Z')])).toBe(0);
    // let in through acl.yaml after that, and removed from it: like any other user removed from acl.yaml
    expect(count(gone('2026-12-02T10:00:00.000Z'), [at('2026-12-03T10:00:00.000Z')])).toBe(50);
    expect(count({ accounts: [], deleted: [{ ...gone('2026-12-02T10:00:00.000Z').deleted[0], quotaGb: 80 }] }, [at('2026-12-03T10:00:00.000Z')])).toBe(80);
    expect(count(view({ blocked: true, retired: true, retiredAt: '2026-12-02T10:00:00.000Z' }), [at('2026-12-03T10:00:00.000Z')])).toBe(50);
  });

  it('a GitHub profile of the same name is not the account', () => {
    expect(count(view(), [profile(3, 'bob')])).toBe(55);
  });

  it('a first sign-in does not count the account twice', () => {
    const small = { ...config, store: { ...config.store, budgetGb: 5 } };
    const v = { file: acl(''), ...view() };
    expect(firstLoginFits(small, mergeAccounts(acl(''), view(), signup), [], 5 * GIB, v, 'bob')).toBe(true);
    expect(firstLoginFits(small, mergeAccounts(acl(''), view(), signup), [], 5 * GIB, v, 'eve')).toBe(false);
  });

  it('profiles this halugraph cannot use count too', async () => {
    const store = { list: async () => [BOB], scan: async () => ({ profiles: [BOB], problems: [{ id: 9 }] }) };
    expect(await everyProfile(store as never)).toEqual([BOB, { id: 9, login: '' }]);
    expect(await everyProfile({ list: async () => [BOB] })).toEqual([BOB]);
  });
});

describe.skipIf(LINUX_ONLY)('in the gateway — cloud mode is Linux-only (spec §13)', () => {
  const PW = 'a long password';
  const ACL = `version: 1\nusers:\n  - login: alice\n    password: ${HA}\n    role: admin\n`;
  let gw: AuthGateway;
  afterEach(() => gw?.close());
  const start = async (before?: (dataDir: string) => Promise<void>) => {
    gw = await startAuthGateway({ aclText: ACL, config: { auth: 'password', signup } });
    await before?.(gw.dataDir);
    await gw.deps.acl.reload();
  };
  const idOf = async (login: string) => (await gw.deps.users.byLogin(login))!.id;

  it('an account signs in as a user, and each write of the file is seen by a reload', async () => {
    await start(async (d) => seedAccount(d, 'bob', PW));
    const jar = new Map<string, string>();
    const r = await gw.passwordSignIn('bob', PW, { jar });
    expect([r.res.status, r.json]).toEqual([200, { redirect: '/bob/' }]);
    expect(gw.deps.acl.decide({ id: await idOf('bob'), login: 'bob' })).toMatchObject({ allowed: true, role: 'user', limits: { quotaBytes: 5 * GIB } });
    const next = await hashOf('another password');
    await edit(gw.dataDir, (d) => void setPassword(d, 'bob', next, T0));
    await gw.deps.acl.reload();
    expect((await gw.passwordSignIn('bob', PW, { jar: new Map() })).res.status).toBe(401);
    expect((await gw.passwordSignIn('bob', 'another password', { jar: new Map() })).res.status).toBe(200);
  });

  it('an account that acl.yaml calls an admin without a password cannot sign in', async () => {
    await start(async (d) => seedAccount(d, 'bob', PW));
    gw.editAcl(`${ACL}  - login: bob\n    role: admin\n`);
    await gw.deps.acl.reload();
    expect((await gw.passwordSignIn('bob', PW)).res.status).toBe(401);
  });

  it('damage at the start: users of acl.yaml sign in, everybody else gets the same 503', async () => {
    await start(async (d) => {
      await seedAccount(d, 'bob', PW);
      fs.writeFileSync(signupFile(d), '{broken');
    });
    expect((await gw.passwordSignIn('alice', 'the ACL password', { jar: new Map() })).res.status).toBe(200);
    const answers = [];
    for (const [login, pw] of [['bob', PW], ['nobody-here', PW], ['alice', 'wrong password']]) {
      const { res, json } = await gw.passwordSignIn(login, pw, { jar: new Map() });
      answers.push([res.status, json]);
    }
    expect(answers[0]).toEqual([503, expect.objectContaining({ code: 'cloud-accounts-unavailable' })]);
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
    expect(gw.logs.filter((l) => l.includes('signup.json'))).toHaveLength(1);
    // repaired from .prev or by hand: a reload is enough
    fs.rmSync(signupFile(gw.dataDir));
    await gw.deps.acl.reload();
    expect((await gw.passwordSignIn('nobody-here', PW, { jar: new Map() })).res.status).toBe(401);
  });

  it('damage while running: the last good accounts stay in force, blocks included; the state before the last write is in .prev', async () => {
    await start(async (d) => {
      await seedAccount(d, 'bob', PW);
      await seedAccount(d, 'eve', PW);
      await edit(d, (x) => void blockAccount(x, 'eve', T0));
    });
    await gw.passwordSignIn('bob', PW);
    fs.writeFileSync(signupFile(gw.dataDir), '{broken');
    const load = await gw.deps.acl.reload();
    expect(load).toMatchObject({ ok: true, accountsProblem: expect.stringContaining('signup.json') });
    expect(gw.deps.acl.decide({ id: await idOf('bob'), login: 'bob' }).allowed).toBe(true);
    expect(gw.deps.acl.decide({ id: ID + 99, login: 'eve' }).allowed).toBe(false);
    expect((await gw.passwordSignIn('bob', PW, { jar: new Map() })).res.status).toBe(503);
    fs.copyFileSync(signupPrevFile(gw.dataDir), signupFile(gw.dataDir));
    expect(await gw.deps.acl.reload()).not.toHaveProperty('accountsProblem');
    expect(gw.deps.acl.decide({ id: ID + 99, login: 'eve' }).allowed).toBe(true); // the last change (the block) is lost
  });

  it('while acl.yaml is invalid a deletion, a new password and a block still reach the people who are signed in', async () => {
    await start(async (d) => {
      for (const login of ['bob', 'carol', 'dave', 'erin']) await seedAccount(d, login, PW);
    });
    const timers = manualTimers(gw.clock.now());
    const heard: boolean[] = [];
    const logs: string[] = [];
    const src = createAclSource({ path: gw.deps.config.aclPath, config: gw.deps.config, clock: timers.clock, log: (l) => logs.push(l), timers, accounts: createAccountsReader(gw.dataDir) });
    await src.reload();
    src.onChange((l) => heard.push(l.ok));
    const ws = { status: () => ({ status: 'stopped', since: '' }), stop: async () => undefined } as unknown as WorkspaceManager;
    const stop = startRevocation({ ...gw.deps, acl: src, clock: timers.clock, workspaces: ws, timers });
    await timers.advance(15_000);
    const id: Record<string, number> = {};
    for (const login of ['bob', 'carol', 'dave', 'erin']) {
      await gw.passwordSignIn(login, PW, { jar: new Map() });
      id[login] = await idOf(login);
    }
    const sessions = async (login: string) => (await gw.deps.sessions.list(id[login])).length;
    const allowed = (login: string) => src.decide({ id: id[login], login }).allowed;

    gw.editAcl('version: 1\nusers: [oops\n');
    await timers.advance(15_000);
    expect(src.current().ok).toBe(false);
    const before = src.lastValid();
    await src.reload();
    expect(src.lastValid()).toBe(before);
    expect(await sessions('bob')).toBe(1);

    const next = await hashOf('another password');
    await edit(gw.dataDir, (d) => {
      deleteAccount(d, 'bob', T0);
      setPassword(d, 'carol', next, T0);
      blockAccount(d, 'dave', T0);
    });
    await timers.advance(30_000);
    expect(['bob', 'carol', 'dave', 'erin'].map(allowed)).toEqual([false, true, false, true]);
    expect(await Promise.all(['bob', 'carol', 'dave', 'erin'].map(sessions))).toEqual([0, 0, 0, 1]);
    // the file stays invalid for new sign-ins, and it is audited once
    expect(src.decide({ id: id.erin, login: 'erin' }, await src.reload())).toMatchObject({ allowed: false, code: 'cloud-acl-invalid' });
    expect(heard).toEqual([false, false]);
    expect((await gw.auditEvents()).filter((e) => e.event === 'acl-invalid')).toHaveLength(1);
    expect(logs.filter((l) => l.startsWith('acl: invalid'))).toHaveLength(1);
    expect(logs.filter((l) => l.includes('merged into the last valid'))).toHaveLength(1);
    stop();
    src.close();
  });

  it('a session of somebody who signed up is never an admin’s through an entry without a password, also from the first moment of a gateway', async () => {
    await start(async (d) => seedAccount(d, 'bob', PW));
    await gw.passwordSignIn('bob', PW);
    const who = { id: await idOf('bob'), login: 'bob' };
    gw.editAcl(`${ACL}  - login: bob\n    role: admin\n`);
    const first = async (withSignup: boolean) => {
      const c = { ...gw.deps.config, signup: withSignup ? signup : null };
      const src = createAclSource({ path: c.aclPath, config: c, clock: gw.clock, log: () => undefined, timers: manualTimers(), accounts: createAccountsReader(gw.dataDir) });
      await src.reload();
      const d = src.decide(who);
      src.close();
      return d.allowed;
    };
    expect([await first(true), await first(false)]).toEqual([false, false]);
    fs.writeFileSync(signupFile(gw.dataDir), '{broken');
    expect([await first(true), await first(false)]).toEqual([false, false]);
  });

  // the sweep of a gateway whose cloud.yaml has or has not signup:
  async function sweep(withSignup: boolean) {
    const timers = manualTimers(gw.clock.now());
    const c = { ...gw.deps.config, signup: withSignup ? signup : null };
    const src = createAclSource({ path: c.aclPath, config: c, clock: gw.clock, log: () => undefined, timers, accounts: createAccountsReader(gw.dataDir) });
    await src.reload();
    const ws = { status: () => ({ status: 'stopped', since: '' }), stop: async () => undefined } as unknown as WorkspaceManager;
    const stop = startRevocation({ ...gw.deps, config: c, acl: src, workspaces: ws, timers });
    await timers.advance(15_000);
    stop();
    const allowed = src.decide({ id: await idOf('bob'), login: 'bob' }).allowed;
    const load = src.current();
    src.close();
    return { allowed, load };
  }

  it('a block outlives a gateway without signup: (the marker alone would not); only a new password lifts it', async () => {
    await start(async (d) => seedAccount(d, 'bob', PW));
    await gw.passwordSignIn('bob', PW);
    const id = await idOf('bob');
    await edit(gw.dataDir, (d) => void blockAccount(d, 'bob', T0));
    await requestRevocation(gw.dataDir, { id, login: 'bob', kind: 'revoke' }, gw.clock);
    expect((await sweep(true)).allowed).toBe(false);
    expect((await sweep(false)).allowed).toBe(false);
    expect((await sweep(true)).allowed).toBe(false);
    const hash = await hashOf(PW);
    await edit(gw.dataDir, (d) => void setPassword(d, 'bob', hash, T0, { unblock: true }));
    expect((await sweep(true)).allowed).toBe(true);
  });

  it('while the accounts cannot be read, no revoke marker is removed', async () => {
    await start(async (d) => seedAccount(d, 'bob', PW));
    await gw.passwordSignIn('bob', PW);
    const id = await idOf('bob');
    await requestRevocation(gw.dataDir, { id, login: 'bob', kind: 'revoke' }, gw.clock);
    await sweep(true);
    const good = fs.readFileSync(signupFile(gw.dataDir));
    fs.writeFileSync(signupFile(gw.dataDir), '{broken');
    await sweep(true);
    expect(await readRevocation(gw.dataDir, id)).not.toBeNull();
    fs.writeFileSync(signupFile(gw.dataDir), good);
    expect((await sweep(true)).allowed).toBe(false);
  });

  it('without signup: loads and audit lines are as before, and keys used or accounts made do not audit a new ACL', async () => {
    await start(async (d) => seedAccount(d, 'bob', PW));
    await gw.passwordSignIn('bob', PW);
    const off = await sweep(false);
    expect(Object.keys(off.load).sort()).toEqual(['acl', 'loadedAt', 'ok', 'sha256']);
    const loads = async () => (await gw.auditEvents()).filter((e) => e.event === 'acl-loaded').length;
    await sweep(true);
    const n = await loads();
    const timers = manualTimers(gw.clock.now());
    const src = createAclSource({ path: gw.deps.config.aclPath, config: gw.deps.config, clock: gw.clock, log: () => undefined, timers, accounts: createAccountsReader(gw.dataDir) });
    await src.reload();
    const ws = { status: () => ({ status: 'stopped', since: '' }), stop: async () => undefined } as unknown as WorkspaceManager;
    const stop = startRevocation({ ...gw.deps, acl: src, workspaces: ws, timers });
    await timers.advance(15_000);
    const first = await loads();
    await seedKeys(gw.dataDir, 2);
    await seedAccount(gw.dataDir, 'carol', PW);
    await timers.advance(15_000); // the stat check every 10 s sees the second file too
    expect(src.decide({ id: ID + 50, login: 'carol' }).allowed).toBe(true);
    expect(await loads()).toBe(first);
    expect(first).toBeGreaterThanOrEqual(n);
    stop();
    src.close();
  });

  it('a deleted account is denied, and its place is free once retired', async () => {
    await start(async (d) => seedAccount(d, 'bob', PW));
    await gw.passwordSignIn('bob', PW);
    await edit(gw.dataDir, (d) => void deleteAccount(d, 'bob', T0));
    await gw.deps.acl.reload();
    const sum = async () => allocatedBytes(gw.deps.config, gw.deps.acl.lastValid()!.acl, await everyProfile(gw.deps.users), gw.deps.acl.signupView!()) / GIB;
    expect(gw.deps.acl.decide({ id: await idOf('bob'), login: 'bob' }).allowed).toBe(false);
    expect(await sum()).toBe(5);
    await edit(gw.dataDir, (d) => void retireAccount(d, 'bob', T0));
    await gw.deps.acl.reload();
    expect(await sum()).toBe(0);
    expect(path.basename(signupFile(gw.dataDir))).toBe('signup.json');
  });
});
