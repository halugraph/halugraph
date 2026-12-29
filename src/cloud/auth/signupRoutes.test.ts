/** `POST /_/auth/signup` (spec §13.3 Sign-up with a CD-Key): every row of the order, the answers and the failures. */
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { cdKeyCheck, formatCdKey } from '../../shared/cdKey';
import type { ApiError } from '../../shared/api';
import { SIGNUP_ERROR_CODES } from '../../shared/cloudApi';
import { SIGNUP_PASSWORD_LONG_TEXT, SIGNUP_PASSWORD_TEXT } from '../../shared/signupPassword';
import { signupConfig } from '../config';
import type { CloudConfig, SignupConfig } from '../contracts';
import { createPasswordChecker, hashPasswordSync, type Derive } from './passwords';
import { createAuthRoutes } from './routes';
import { HALUGRAPH } from '../../shared/brands/halugraph';
import { signupAnswer } from './signupRoutes';
import { readSignup, revokeKeys, signupFile } from './signupStore';
import { startAuthGateway, type AuthGateway } from './testAuthGateway';
import { edit, seedAccount, seedKeys } from './testSignup';
import { testConfig } from './testConfig';

const PW = 'a long password';
const CAROL = hashPasswordSync('carol-password', { n: 2 ** 14 });
const ACL = `version: 1\nusers:\n  - login: carol\n    role: admin\n    password: ${CAROL}\n  - login: dave\n`;
const UNKNOWN = (() => {
  const body = 'BCDFGHJKMNPQRTVWXY3479BC';
  return body + cdKeyCheck(body);
})();

// cloud mode is Linux-only (spec §13)
describe.skipIf(process.platform === 'win32')('the sign-up with a CD-Key', () => {
  let gw: AuthGateway;
  let derived = 0;
  /** Runs inside the hash, once it is asked for (races). */
  let duringHash: (() => Promise<void>) | null = null;
  afterEach(async () => {
    duringHash = null;
    await gw?.close();
  });

  const derive: Derive = async (password, salt, keylen) => {
    derived++;
    await duringHash?.();
    return createHash('sha512').update(salt).update(password).digest().subarray(0, keylen);
  };

  async function start(o: { signup?: Partial<SignupConfig> | null; config?: Partial<CloudConfig>; checker?: { concurrency?: number; queue?: number }; acl?: string } = {}) {
    derived = 0;
    gw = await startAuthGateway({
      aclText: o.acl ?? ACL,
      config: { auth: 'password', signup: o.signup === null ? null : signupConfig(o.signup), ...o.config },
      routes: createAuthRoutes({ passwordChecker: createPasswordChecker({ derive, ...o.checker }) }),
    });
    await gw.deps.acl.reload();
  }

  type Answer = { status: number; json: ApiError & { redirect?: string }; res: Response };
  async function signUp(key: unknown, login: unknown = 'bob', password: unknown = PW, o: { ip?: string; ret?: unknown; jar?: Map<string, string> } = {}): Promise<Answer> {
    const res = await gw.send('POST', '/_/auth/signup', { jar: o.jar ?? new Map(), ip: o.ip, body: { key, login, password, ...(o.ret !== undefined ? { return: o.ret } : {}) } });
    return { status: res.status, json: (await res.json()) as Answer['json'], res };
  }
  const data = async () => {
    const r = await readSignup(gw.dataDir);
    if (!r.ok) throw new Error(r.error);
    return r.data;
  };
  const unused = async () => (await data()).batches.flatMap((b) => b.keys).filter((k) => !k.used).length;
  const events = async (event: string) => (await gw.auditEvents()).filter((e) => e.event === event);
  const code = (a: Answer) => [a.status, a.json.code, a.json.field];

  it('makes the account, signs it in and audits it; the account signs in again; the key is used', async () => {
    await start();
    const [key] = await seedKeys(gw.dataDir, 2);
    const jar = new Map<string, string>();
    const a = await signUp(` ${formatCdKey(key).toLowerCase()} `, 'bob', PW, { jar });
    expect([a.status, a.json]).toEqual([200, { redirect: '/bob/' }]);
    expect(a.res.headers.get('cache-control')).toBe('no-store');
    expect(a.res.headers.getSetCookie().join()).toMatch(/^hlg_session=.*HttpOnly.*SameSite=Lax/i);
    expect((await gw.get('/_/api/sessions', { jar })).status).toBe(200);
    const d = await data();
    expect(d.accounts).toMatchObject([{ login: 'bob', batch: 'friends-1', key: 1, quotaGb: 5 }]);
    expect(d.batches[0].keys[0].used).toMatchObject({ login: 'bob' });
    expect(d.batches[0].keys[1].used).toBeUndefined();
    expect((await gw.deps.users.byLogin('bob'))?.source).toBe('password');
    expect(await events('account-created')).toMatchObject([{ actor: null, target: 'login bob', reason: 'CD-Key friends-1 #1', result: 'ok', ip: '203.0.113.1' }]);
    expect(await events('login-succeeded')).toMatchObject([{ actor: { login: 'bob' }, reason: 'user, first login, CD-Key' }]);
    expect((await gw.passwordSignIn('bob', PW, { jar: new Map() })).res.status).toBe(200);
    // nothing secret in the log or the audit
    const text = JSON.stringify(await gw.auditEvents()) + gw.logs.join('\n');
    for (const s of [key, formatCdKey(key), PW, 'scrypt$']) expect(text).not.toContain(s);
  });

  it('goes to the return path when it is one of this site', async () => {
    await start();
    const [a, b, c] = await seedKeys(gw.dataDir, 3);
    expect((await signUp(a, 'bob', PW, { ret: '/bob/x/?y=1' })).json.redirect).toBe('/bob/x/?y=1');
    expect((await signUp(b, 'erin', PW, { ret: '//evil.example/' })).json.redirect).toBe('/erin/');
    expect((await signUp(c, 'frank', PW, { ret: '/_/signup?return=/x' })).json.redirect).toBe('/frank/');
  });

  it('1. the shape: strings only, bounded; nothing is spent or audited', async () => {
    await start();
    const [key] = await seedKeys(gw.dataDir, 1);
    for (const body of ['[]', '"x"', '{}', '{"key":1,"login":"bob","password":"x"}', '{"key":"x","login":"bob"}', '{"key":"x","login":"bob","password":"p","return":1}'])
      expect((await gw.send('POST', '/_/auth/signup', { rawBody: body })).status, body).toBe(400);
    expect(code(await signUp('B'.repeat(101)))).toEqual([400, 'cloud-cdkey-format', 'key']);
    expect(code(await signUp(key, 'b'.repeat(101)))).toEqual([400, 'cloud-login-form', 'login']);
    const long = await signUp(key, 'bob', 'é'.repeat(600));
    expect([...code(long), long.json.error]).toEqual([400, 'cloud-password-weak', 'password', SIGNUP_PASSWORD_LONG_TEXT]);
    expect(await gw.auditEvents()).toEqual((await gw.auditEvents()).filter((e) => e.event === 'acl-loaded'));
    expect(derived).toBe(0);
  });

  it('1. closed: 403, before the key is looked at', async () => {
    await start({ signup: { open: false } });
    const [key] = await seedKeys(gw.dataDir, 1);
    const real = await signUp(key);
    expect([real.status, real.json]).toEqual([403, { error: 'Sign-up is closed right now.', code: 'cloud-signup-closed' }]);
    expect((await signUp('x')).json).toEqual(real.json);
    expect(await unused()).toBe(1);
  });

  it('without signup: the route does not exist', async () => {
    await start({ signup: null });
    expect((await gw.send('POST', '/_/auth/signup', { body: { key: UNKNOWN, login: 'bob', password: PW } })).status).toBe(404);
  });

  it('2. twenty wrong keys from one address in 10 minutes, then 429 with the minutes; another network is not affected', async () => {
    await start();
    const [key] = await seedKeys(gw.dataDir, 1);
    for (let i = 0; i < 20; i++) expect((await signUp(UNKNOWN)).status).toBe(403);
    const a = await signUp(key);
    expect(code(a)).toEqual([429, 'cloud-rate-limited', undefined]);
    expect(a.json.error).toMatch(/^Too many attempts\. Try again in \d+ minute\(s\)\.$/);
    expect(Number(a.res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await signUp(key, 'bob', PW, { ip: '198.51.100.7' })).status).toBe(200);
  });

  it('3. a bad key answers the same bytes for a free, a taken and a senseless login, and never runs scrypt', async () => {
    await start();
    const [used, revoked, , expired] = [...(await seedKeys(gw.dataDir, 3)), ...(await seedKeys(gw.dataDir, 1, { id: 'friends-2', expiresAt: '2026-09-01T00:00:00.000Z' }))];
    await edit(gw.dataDir, (d) => {
      d.batches[0].keys[0].used = { login: 'zoe', at: d.batches[0].createdAt };
      revokeKeys(d, d.batches[0], [2], d.batches[0].createdAt);
    });
    for (const [key, status, c, text] of [
      ['', 400, 'cloud-cdkey-format', /^That is not a complete CD-Key\./],
      [used.slice(0, 24), 400, 'cloud-cdkey-format', /never contains 0, 1, 2, 5, 6, 8 or the letters A E I L O S U Z/],
      [used.slice(0, 24) + (used[24] === 'B' ? 'C' : 'B'), 400, 'cloud-cdkey-format', /complete/],
      [UNKNOWN, 403, 'cloud-cdkey-unknown', /^This CD-Key does not exist on 127\.0\.0\.1:\d+\./],
      [used, 409, 'cloud-cdkey-used', /^This CD-Key has already been used\. If it was you, sign in\.$/],
      [revoked, 403, 'cloud-cdkey-ended', /^This CD-Key is no longer valid\./],
      [expired, 403, 'cloud-cdkey-ended', /^This CD-Key is no longer valid\./],
    ] as const) {
      const answers = [];
      for (const [i, login] of ['bob', 'carol', 'NOT A LOGIN', ''].entries()) answers.push(await signUp(key, login, i % 2 ? '' : PW, { ip: `198.51.${100 + i}.7` }));
      expect(code(answers[0]), c).toEqual([status, c, 'key']);
      expect(answers[0].json.error).toMatch(text);
      for (const a of answers) expect(a.json).toEqual(answers[0].json);
    }
    expect(derived).toBe(0);
    const refused = await events('signup-refused');
    expect(refused.map((e) => e.reason)).toContain('cloud-cdkey-used: CD-Key friends-1 #1');
    expect(refused.map((e) => e.reason)).toContain('cloud-cdkey-ended: CD-Key friends-1 #2, revoked');
    expect(refused.map((e) => e.reason)).toContain('cloud-cdkey-ended: CD-Key friends-2 #1, expired');
    // the login typed next to a bad key is never named
    expect(refused.every((e) => e.target === undefined)).toBe(true);
    expect(JSON.stringify(refused)).not.toContain(UNKNOWN);
  });

  it('4. a real key gives the address tokens back: 25 people behind one address', async () => {
    await start();
    const keys = await seedKeys(gw.dataDir, 25);
    for (const [i, key] of keys.entries()) expect((await signUp(key, `student-${'abcdefghjkmnpqrtuvwxyz347'[i]}x`)).status, String(i)).toBe(200);
    expect((await data()).accounts).toHaveLength(25);
  });

  it('4. one key allows 20 attempts an hour; after that its address pays too', async () => {
    await start();
    const [key, other] = await seedKeys(gw.dataDir, 2);
    for (let i = 0; i < 20; i++) expect(code(await signUp(key, 'carol', PW, { ip: `198.51.100.${i % 3}` }))).toEqual([409, 'cloud-login-taken', 'login']);
    for (let i = 0; i < 20; i++) expect((await signUp(key, 'bob', PW, { ip: '192.0.2.1' })).json.code).toBe('cloud-rate-limited');
    expect((await events('signup-refused')).map((e) => e.reason)).toContain('cloud-rate-limited: CD-Key friends-1 #1');
    // the address has no tokens left, so its next request stops before the key
    expect(gw.deps.rate.take('login', '192.0.2.1').ok).toBe(false);
    expect((await signUp(other, 'bob')).status).toBe(200);
  });

  it("(brands) 5. the reserved names of the site's brand count beside cloud.yaml's", async () => {
    await start({ signup: { reservedLogins: ['acme'] }, config: { brand: { ...HALUGRAPH, reserved: ['sample'] } } });
    const [key] = await seedKeys(gw.dataDir, 1);
    for (const login of ['sample', 'my-sample', 'my-acme']) expect(code(await signUp(key, login)), login).toEqual([409, 'cloud-login-taken', 'login']);
    expect((await signUp(key, 'sampler')).status).toBe(200);
  });

  it('5. the login and the password: form, reserved, weak; the key stays unused', async () => {
    await start({ signup: { reservedLogins: ['acme'] } });
    const [key, second] = await seedKeys(gw.dataDir, 2);
    for (const login of ['', 'ab', 'Bob', 'bob_x', '-bob', 'b--ob', '123', 'x'.repeat(31), 'böb']) expect(code(await signUp(key, login)), login).toEqual([400, 'cloud-login-form', 'login']);
    for (const login of ['admin', 'my-acme', 'halugraph-team', 'www']) expect(code(await signUp(key, login)), login).toEqual([409, 'cloud-login-taken', 'login']);
    const weak = await signUp(second, 'bob', 'too short');
    expect([...code(weak), weak.json.error]).toEqual([400, 'cloud-password-weak', 'password', SIGNUP_PASSWORD_TEXT]);
    for (const p of ['bob-the-builder', 'BOB-THE-BUILDER']) expect(code(await signUp(second, 'bob-the-builder', p))).toEqual([400, 'cloud-password-weak', 'password']);
    for (const p of [second, formatCdKey(second).toLowerCase()]) expect((await signUp(second, 'bob', p)).json.code).toBe('cloud-password-weak');
    expect(derived).toBe(0);
    expect(await unused()).toBe(2);
    const refused = await events('signup-refused');
    // a text that is no login may be a password in the wrong field: not named
    expect(refused.filter((e) => e.reason?.startsWith('cloud-login-form')).every((e) => e.target === undefined)).toBe(true);
    expect(refused.map((e) => e.target)).toContain('login my-acme');
  });

  it('6. taken: acl.yaml with and without a password, a profile, an account, a deleted one, and look-alikes: one answer', async () => {
    await start();
    const [key] = await seedKeys(gw.dataDir, 1);
    await gw.deps.users.upsertPasswordLogin!('gone-user');
    await seedAccount(gw.dataDir, 'mia');
    await edit(gw.dataDir, (d) => void d.deleted.push({ login: 'eve', deletedAt: d.accounts[0].createdAt, quotaGb: 5 }));
    const texts = new Set<string>();
    for (const login of ['carol', 'dave', 'gone-user', 'mia', 'eve', 'car0l', 'm1a', 'g-oneuser']) {
      const a = await signUp(key, login);
      expect(code(a), login).toEqual([409, 'cloud-login-taken', 'login']);
      texts.add(a.json.error);
    }
    expect([...texts]).toEqual(['That login name is not available. Try another one.']);
    expect(derived).toBe(0);
    expect(await unused()).toBe(1);
  });

  it('6. an ACL, accounts file or profile that cannot be used: 503, the key unused', async () => {
    await start();
    const [key] = await seedKeys(gw.dataDir, 1);
    gw.editAcl('nonsense: [');
    const acl = await signUp(key);
    expect([...code(acl), acl.json.error]).toEqual([503, 'cloud-acl-invalid', undefined, 'Sign-up is paused. Your CD-Key is not used up: try again later.']);
    gw.editAcl(ACL);
    const dir = path.join(gw.dataDir, 'users', String(2 ** 50 + 9));
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, 'profile.json'), '{');
    expect([...code(await signUp(key))]).toEqual([503, 'cloud-profile-damaged', undefined]);
    await fsp.rm(dir, { recursive: true });
    const good = await fsp.readFile(signupFile(gw.dataDir));
    await fsp.writeFile(signupFile(gw.dataDir), '{');
    expect(code(await signUp(key))).toEqual([503, 'cloud-accounts-unavailable', undefined]);
    await fsp.writeFile(signupFile(gw.dataDir), good);
    expect((await signUp(key)).status).toBe(200);
  });

  const roomFor = (gb: number): Partial<CloudConfig> => ({ store: { ...testConfig().store, budgetGb: gb } });

  it('7. a full store: 503 cloud-store-full, no scrypt, the key unused', async () => {
    await start({ config: roomFor(4) });
    const [key] = await seedKeys(gw.dataDir, 1);
    const a = await signUp(key);
    expect(code(a)).toEqual([503, 'cloud-store-full', undefined]);
    expect(a.json.error).toMatch(/ has no room for a new account right now\. Your CD-Key is not used up: try again later\.$/);
    expect([derived, await unused()]).toEqual([0, 1]);
  });

  it('8. no place in the checker: 503 busy with Retry-After, the key unused', async () => {
    await start({ checker: { concurrency: 1, queue: 0 } });
    const [a, b] = await seedKeys(gw.dataDir, 2);
    let second!: Answer;
    duringHash = async () => {
      duringHash = null;
      second = await signUp(b, 'erin');
    };
    expect((await signUp(a)).status).toBe(200);
    expect(code(second)).toEqual([503, 'busy', undefined]);
    expect(second.res.headers.get('retry-after')).toBe('2');
    expect((await signUp(b, 'erin')).status).toBe(200);
  });

  it('9. the same key at once: one account, the others 409', async () => {
    await start();
    const [key] = await seedKeys(gw.dataDir, 1);
    const all = await Promise.all(['bob', 'erin', 'frank', 'grace', 'heidi'].map((l) => signUp(key, l)));
    expect(all.filter((a) => a.status === 200)).toHaveLength(1);
    for (const a of all.filter((x) => x.status !== 200)) expect(code(a)).toEqual([409, 'cloud-cdkey-used', 'key']);
    expect((await data()).accounts).toHaveLength(1);
    expect(await events('account-created')).toHaveLength(1);
  });

  it('9. two keys, one login: one account, the other key unused', async () => {
    await start();
    const [a, b] = await seedKeys(gw.dataDir, 2);
    const all = await Promise.all([signUp(a, 'bob'), signUp(b, 'bob')]);
    expect(all.map((x) => x.json.code ?? 'ok').sort()).toEqual(['cloud-login-taken', 'ok']);
    expect(await unused()).toBe(1);
  });

  it('9. two keys, room for one: 200 and 503, the second key unused', async () => {
    await start({ config: roomFor(9) });
    const [a, b] = await seedKeys(gw.dataDir, 2);
    const all = await Promise.all([signUp(a, 'bob'), signUp(b, 'erin')]);
    expect(all.map((x) => x.json.code ?? 'ok').sort()).toEqual(['cloud-store-full', 'ok']);
    expect(await unused()).toBe(1);
  });

  it.each([
    ['the key is revoked', 'cloud-cdkey-ended', () => edit(gw.dataDir, (d) => void revokeKeys(d, d.batches[0], null, d.batches[0].createdAt))],
    ['acl.yaml gets the login', 'cloud-login-taken', async () => gw.editAcl(`${ACL}  - login: bob\n`)],
    ['acl.yaml breaks', 'cloud-acl-invalid', async () => gw.editAcl('nonsense: [')],
    ['a profile takes the login', 'cloud-login-taken', () => gw.deps.users.upsertPasswordLogin!('bob')],
  ] as const)('9. while the password is hashed %s: %s, no account', async (_what, want, change) => {
    await start();
    const [key] = await seedKeys(gw.dataDir, 1);
    duringHash = async () => void (await change());
    expect((await signUp(key)).json.code).toBe(want);
    expect((await data()).accounts).toEqual([]);
    expect(await unused()).toBe(1);
    expect(await events('account-created')).toEqual([]);
  });

  it('9. the audit line cannot be written: 503, nothing changed', async () => {
    await start();
    const [key] = await seedKeys(gw.dataDir, 1);
    const write = gw.deps.audit.write.bind(gw.deps.audit);
    vi.spyOn(gw.deps.audit, 'write').mockImplementation(async (e) => {
      if (e.event === 'account-created') throw new Error('EIO');
      return write(e);
    });
    const a = await signUp(key);
    expect([a.status, a.json.error]).toEqual([503, 'Sign-up is paused. Your CD-Key is not used up: try again later.']);
    expect([(await data()).accounts.length, await unused()]).toEqual([0, 1]);
  });

  it('9. the file cannot be written after the audit line: 503, a failed signup-refused, the key unused', async () => {
    await start();
    const [key] = await seedKeys(gw.dataDir, 1);
    // a folder where the .prev copy goes: its rename fails
    await fsp.rm(`${signupFile(gw.dataDir)}.prev`, { force: true });
    await fsp.mkdir(path.join(`${signupFile(gw.dataDir)}.prev`, 'x'), { recursive: true });
    expect(code(await signUp(key))).toEqual([503, 'cloud-accounts-unavailable', undefined]);
    expect(await events('account-created')).toHaveLength(1);
    expect(await events('signup-refused')).toMatchObject([{ result: 'failed', target: 'login bob' }]);
    expect(await unused()).toBe(1);
  });

  it.each([
    ['the profile cannot be bound', () => vi.spyOn(gw.deps.users as { upsertPasswordLogin(l: string): Promise<unknown> }, 'upsertPasswordLogin').mockRejectedValueOnce(new Error('EIO'))],
    ['the session cannot be started', () => vi.spyOn(gw.deps.sessions, 'create').mockRejectedValueOnce(new Error('EIO'))],
  ] as const)('10. %s: "Your account was created", and signing in works', async (_what, breakIt) => {
    await start();
    const [key] = await seedKeys(gw.dataDir, 1);
    breakIt();
    const a = await signUp(key);
    expect([a.status, a.json]).toEqual([503, { error: 'Your account was created. Sign in with your new login and password.', code: 'cloud-signup-signin' }]);
    expect(a.res.headers.getSetCookie()).toEqual([]);
    expect((await signUp(key, 'erin')).json.code).toBe('cloud-cdkey-used');
    expect((await gw.passwordSignIn('bob', PW, { jar: new Map() })).res.status).toBe(200);
  });

  it('10. blocked between the commit and the session: no session', async () => {
    await start();
    const [key] = await seedKeys(gw.dataDir, 1);
    const create = gw.deps.sessions.create.bind(gw.deps.sessions);
    vi.spyOn(gw.deps.sessions, 'create').mockImplementationOnce(async (...args) => {
      await edit(gw.dataDir, (d) => void (d.accounts[0].blockedAt = d.accounts[0].createdAt));
      await gw.deps.acl.reload();
      return create(...args);
    });
    expect((await signUp(key)).json.code).toBe('cloud-signup-signin');
    expect((await gw.deps.sessions.list((await gw.deps.users.byLogin('bob'))!.id)).length).toBe(0);
  });

  it('at a browser signed in as someone else, that session ends', async () => {
    await start({ acl: 'version: 1\nusers: []\n' });
    const [a, b] = await seedKeys(gw.dataDir, 2);
    const jar = new Map<string, string>();
    await signUp(a, 'bob', PW, { jar });
    expect((await signUp(b, 'erin', PW, { jar })).status).toBe(200);
    expect(await events('logout')).toHaveLength(1);
    expect((await gw.deps.sessions.list((await gw.deps.users.byLogin('bob'))!.id)).length).toBe(0);
  });

  it('every code has an answer that does not say GitHub or name another person', () => {
    for (const c of [...SIGNUP_ERROR_CODES.filter((x) => x !== 'cloud-password-wrong'), 'busy' as const]) {
      const a = signupAnswer(c, 'halugraph.com');
      expect(a.status).toBeGreaterThanOrEqual(400);
      expect(a.error).toMatch(/[.]$/);
      expect(a.error).not.toMatch(/github/i);
    }
    expect(signupAnswer('cloud-rate-limited', 'h', 61).error).toBe('Too many attempts. Try again in 2 minute(s).');
  });
});
