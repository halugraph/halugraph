/** The password change of an account made with a CD-Key (spec §13.3 Sign-up with a CD-Key): `POST /_/api/account/password`. */
import fs from 'node:fs';
import { formatCdKey } from '../../shared/cdKey';
import { SIGNUP_PASSWORD_CONTROL_TEXT, SIGNUP_PASSWORD_LONG_TEXT, SIGNUP_PASSWORD_TEXT } from '../../shared/signupPassword';
import { CLOUD_ROUTES } from '../../shared/cloudApi';
import { signupConfig } from '../config';
import type { AuditLog } from '../contracts';
import { createPasswordChecker, scryptDerive, verifyPasswordSync, type Derive } from './passwords';
import { PASSWORD_FAILURE_RULE, PASSWORD_SUCCESS_RULE } from './rateLimit';
import { requestRevocation, startRevocation } from './revoke';
import { createAuthRoutes } from './routes';
import { blockAccount, newCdKey, readSignup, setPassword, signupFile } from './signupStore';
import { startAuthGateway, type AuthGateway } from './testAuthGateway';
import { edit, hashOf, seedAccount } from './testSignup';

const OLD = 'a long password';
const NEW = 'another long password';
const PATH = '/_/api/account/password';

// cloud mode is Linux-only (spec §13)
describe.skipIf(process.platform === 'win32')('the password change', () => {
  let gw: AuthGateway;
  afterEach(() => gw?.close());

  const start = async (o: { derive?: Derive; aclText?: string; concurrency?: number; queue?: number } = {}) => {
    const routes = createAuthRoutes({ passwordChecker: createPasswordChecker({ derive: o.derive ?? scryptDerive, concurrency: o.concurrency, queue: o.queue }) });
    gw = await startAuthGateway({ aclText: o.aclText ?? 'version: 1\nusers: []\n', config: { auth: 'password', signup: signupConfig() }, routes });
    await seedAccount(gw.dataDir, 'bob', OLD);
    return gw;
  };
  type Jar = Map<string, string>;
  const signedIn = async (login = 'bob', password = OLD): Promise<Jar> => {
    const jar: Jar = new Map();
    expect((await gw.passwordSignIn(login, password, { jar })).res.status).toBe(200);
    return jar;
  };
  const change = async (jar: Jar, body: unknown = { current: OLD, next: NEW }, ip?: string) => {
    const res = await gw.send('POST', PATH, { jar, body, ip });
    return { res, json: (await res.json()) as { ok?: boolean; error?: string; hint?: string; code?: string; field?: string } };
  };
  const sessionsStatus = async (jar: Jar) => (await gw.get('/_/api/sessions', { jar })).status;
  const stored = async () => {
    const r = await readSignup(gw.dataDir);
    if (!r.ok) throw new Error(r.error);
    return r.data.accounts.find((a) => a.login === 'bob')!;
  };
  const events = async (event: string) => (await gw.auditEvents()).filter((e) => e.event === event);

  it('is the route of the contract', () => {
    expect(CLOUD_ROUTES.changePassword).toBe(`POST ${PATH}`);
  });

  it('keeps this browser with a new session, ends the others, and only the new password signs in', async () => {
    await start();
    const stop = startRevocation(gw.deps);
    try {
      const here = await signedIn();
      const there = await signedIn();
      gw.clock.set(gw.clock.now() + 1000);
      const before = [...here.values()];
      const { res, json } = await change(here);
      expect([res.status, json]).toEqual([200, { ok: true }]);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.getSetCookie().join()).toMatch(/HttpOnly/i);
      expect([...here.values()]).not.toEqual(before);
      await stop.sweepNow();
      expect(await sessionsStatus(here)).toBe(200);
      expect(await sessionsStatus(there)).toBe(401);
      expect((await gw.passwordSignIn('bob', OLD, { jar: new Map() })).res.status).toBe(401);
      expect((await gw.passwordSignIn('bob', NEW, { jar: new Map() })).res.status).toBe(200);
    } finally {
      stop();
      await stop.idle();
    }
    const a = await stored();
    expect(verifyPasswordSync(a.password, NEW)).toBe(true);
    expect(a.passwordChangedAt).toBe(new Date(gw.clock.now()).toISOString());
    expect(await events('account-password-changed')).toMatchObject([{ actor: { login: 'bob' }, result: 'ok', target: 'login bob' }]);
    const log = JSON.stringify(await gw.auditEvents()) + gw.logs.join('\n');
    for (const secret of [OLD, NEW, a.password]) expect(log).not.toContain(secret);
  });

  it('a signed-out browser gets 401', async () => {
    await start();
    expect((await change(new Map())).res.status).toBe(401);
  });

  it('a wrong current password: 403, the session stays, nothing changes, and the failures of the sign-in count', async () => {
    await start();
    const jar = await signedIn();
    const before = await stored();
    const wrong = await change(jar, { current: 'not my password', next: NEW });
    expect(wrong.res.status).toBe(403);
    expect(wrong.json).toEqual({ error: 'That is not your current password', code: 'cloud-password-wrong', field: 'current' });
    expect(await sessionsStatus(jar)).toBe(200);
    expect(await stored()).toEqual(before);
    expect(await events('account-password-changed')).toMatchObject([{ actor: { login: 'bob' }, result: 'refused', reason: 'cloud-password-wrong' }]);
    for (let i = 1; i < PASSWORD_FAILURE_RULE.capacity; i++) expect((await change(jar, { current: `wrong ${i}`, next: NEW })).res.status).toBe(403);
    const limited = await change(jar);
    expect(limited.res.status).toBe(429);
    expect(limited.json).toMatchObject({ code: 'cloud-rate-limited', error: expect.stringMatching(/^Too many attempts\. Try again in \d+ minute\(s\)\.$/) });
    expect(Number(limited.res.headers.get('retry-after'))).toBeGreaterThan(0);
    // one count for both ways to guess, per network
    expect((await gw.passwordSignIn('bob', OLD, { jar: new Map() })).res.status).toBe(429);
    expect((await change(jar, undefined, '198.51.100.9')).res.status).toBe(200);
  });

  it('right passwords share the sign-in limit, so a loop cannot hold the checker', async () => {
    await start();
    const jar = await signedIn();
    for (let i = 1; i < PASSWORD_SUCCESS_RULE.capacity; i++) await gw.passwordSignIn('bob', OLD, { jar: new Map() });
    expect((await change(jar)).res.status).toBe(429);
  });

  it('a user of acl.yaml gets 409, also when an account of the same name exists', async () => {
    const hash = await hashOf('the ACL password');
    await start({ aclText: `version: 1\nusers:\n  - login: bob\n    password: ${hash}\n` });
    const jar = await signedIn('bob', 'the ACL password');
    const r = await change(jar, { current: 'the ACL password', next: NEW });
    expect(r.res.status).toBe(409);
    expect(r.json).toEqual({ error: `Your password is set by the person who runs ${new URL(gw.publicUrl).hostname}.`, code: 'not-available' });
    expect(verifyPasswordSync((await stored()).password, OLD)).toBe(true);
  });

  it('the new password: at least 10 characters, not the login, not a CD-Key, no control characters', async () => {
    let derived = 0;
    await start({ derive: (...a) => (derived++, scryptDerive(...a)) });
    const jar = await signedIn();
    const before = derived;
    const key = newCdKey();
    for (const next of ['123456789', '', key, formatCdKey(key).toLowerCase(), 'tab\tin the middle', 'x'.repeat(1025), '😀😀😀😀😀😀😀😀😀']) {
      const r = await change(jar, { current: OLD, next });
      expect([r.res.status, r.json.code, r.json.field], next).toEqual([400, 'cloud-password-weak', 'next']);
      expect(r.json.error).toBe(next.includes('\t') ? SIGNUP_PASSWORD_CONTROL_TEXT : next.length > 1000 ? SIGNUP_PASSWORD_LONG_TEXT : SIGNUP_PASSWORD_TEXT);
    }
    expect(derived).toBe(before);
    await edit(gw.dataDir, (d) => void (d.accounts[0].login = 'bob-the-builder'));
    const long = await signedIn('bob-the-builder');
    expect((await change(long, { current: OLD, next: 'Bob-The-Builder' })).json.code).toBe('cloud-password-weak');
  });

  it('bodies that are not the contract are 400', async () => {
    await start();
    const jar = await signedIn();
    for (const body of [[], 'x', {}, { current: OLD }, { current: 1, next: NEW }, { current: OLD, next: null }, { current: 'x'.repeat(1025), next: NEW }, { current: OLD, next: NEW, login: 'alice' }])
      expect((await change(jar, body)).res.status, JSON.stringify(body).slice(0, 60)).toBe(400);
  });

  it('a password that changed while this one was checked: 409, and the other change stays', async () => {
    const other = await hashOf('set by someone else');
    let hook: (() => Promise<void>) | null = null;
    await start({
      derive: async (...a) => {
        const h = hook;
        hook = null;
        await h?.();
        return scryptDerive(...a);
      },
    });
    const jar = await signedIn();
    hook = async () => void (await edit(gw.dataDir, (d) => void setPassword(d, 'bob', other, '2026-12-01T11:00:00.000Z')));
    const r = await change(jar);
    expect([r.res.status, r.json.error]).toEqual([409, 'Your password was changed meanwhile']);
    expect((await stored()).password).toBe(other);
    expect(await events('account-password-changed')).toEqual([]);
  });

  it('a person blocked meanwhile cannot change it: the block and the password stay', async () => {
    let hook: (() => Promise<void>) | null = null;
    await start({
      derive: async (...a) => {
        const h = hook;
        hook = null;
        await h?.();
        return scryptDerive(...a);
      },
    });
    const jar = await signedIn();
    hook = async () => void (await edit(gw.dataDir, (d) => void blockAccount(d, 'bob', '2026-12-01T11:00:00.000Z')));
    expect((await change(jar)).res.status).toBe(403);
    const a = await stored();
    expect(a.blockedAt).toBeDefined();
    expect(verifyPasswordSync(a.password, OLD)).toBe(true);
    // and with the block in force before the request
    expect((await change(jar)).res.status).toBe(403);
  });

  it('a revoke marker that no sweep has read yet refuses the change (its fingerprint would follow the new hash)', async () => {
    await start();
    const jar = await signedIn();
    const bob = (await gw.deps.users.byLogin('bob'))!;
    await requestRevocation(gw.dataDir, { id: bob.id, login: 'bob', kind: 'revoke' }, gw.clock);
    expect((await change(jar)).res.status).toBe(403);
    expect(verifyPasswordSync((await stored()).password, OLD)).toBe(true);
  });

  it('a damaged accounts file or an invalid ACL: 503, nothing changes', async () => {
    await start();
    const jar = await signedIn();
    const good = fs.readFileSync(signupFile(gw.dataDir));
    fs.writeFileSync(signupFile(gw.dataDir), '{broken');
    const r = await change(jar);
    expect([r.res.status, r.json.code]).toEqual([503, 'cloud-accounts-unavailable']);
    fs.writeFileSync(signupFile(gw.dataDir), good);
    gw.editAcl('version: 1\nusers: 3\n');
    expect((await change(jar)).json.code).toBe('cloud-acl-invalid');
    expect(verifyPasswordSync((await stored()).password, OLD)).toBe(true);
  });

  it('no audit line, no change (503); the session stays', async () => {
    await start();
    const jar = await signedIn();
    const audit = gw.deps.audit as { write: AuditLog['write'] };
    const write = audit.write.bind(audit);
    audit.write = (e) => (e.event === 'account-password-changed' ? Promise.reject(new Error('disk full')) : write(e));
    const r = await change(jar);
    expect([r.res.status, r.json.code]).toEqual([503, 'audit-failed']);
    expect(verifyPasswordSync((await stored()).password, OLD)).toBe(true);
    expect(await sessionsStatus(jar)).toBe(200);
  });

  it('a write that fails after its line leaves a line that says so', async () => {
    await start();
    const jar = await signedIn();
    fs.mkdirSync(`${signupFile(gw.dataDir)}.prev`);
    expect((await change(jar)).res.status).toBeGreaterThanOrEqual(500);
    expect((await events('account-password-changed')).map((e) => e.result)).toEqual(['ok', 'failed']);
    expect(verifyPasswordSync((await stored()).password, OLD)).toBe(true);
  });

  it('the password is changed but no session can be made: 503 says so', async () => {
    await start();
    const jar = await signedIn();
    const audit = gw.deps.audit as { write: AuditLog['write'] };
    const write = audit.write.bind(audit);
    audit.write = (e) => (e.event === 'login-succeeded' ? Promise.reject(new Error('disk full')) : write(e));
    const r = await change(jar);
    expect([r.res.status, r.json.code, r.json.error]).toEqual([503, 'cloud-signup-signin', 'Your password was changed. Sign in with your new password.']);
    expect(verifyPasswordSync((await stored()).password, NEW)).toBe(true);
  });

  it('busy: no place in the checker', async () => {
    let release: (() => void) | null = null;
    let hold = false;
    await start({ concurrency: 1, queue: 0, derive: async (...a) => (hold && (await new Promise<void>((r) => (release = r))), scryptDerive(...a)) });
    const jar = await signedIn();
    hold = true;
    const first = change(jar);
    await vi.waitFor(() => expect(release).not.toBeNull());
    const second = await change(jar);
    expect([second.res.status, second.json.code]).toEqual([503, 'busy']);
    expect(second.res.headers.get('retry-after')).toBeTruthy();
    hold = false;
    release!();
    expect((await first).res.status).toBe(200);
  });
});
