/**
 * The password change through the whole gateway (spec §13.3 Sign-up with a CD-Key): the session cookie, the Origin check and the
 * running revocation sweep are the real ones. This browser goes on with its new cookie; its old one and every other
 * browser are signed out at once.
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { signupConfig } from '../config';
import { seedAccount } from '../auth/testSignup';
import type { CloudHarness } from '../testing/harness';
import { eventually, makeFakeBuilds, startCloudHarness } from '../testing/harness';

const OLD = 'a long password';
const NEW = 'another long password';

describe.skipIf(process.platform === 'win32')('the password change over HTTP — cloud mode is Linux-only (spec §13)', () => {
  let h: CloudHarness<null>;
  let tmp: string;
  beforeAll(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg password change-'));
    h = await startCloudHarness({ auth: 'password', users: [{ id: 1, login: 'alice', password: 'alice password' }], admins: ['alice'], config: { signup: signupConfig() }, ...(await makeFakeBuilds(tmp)) });
    await seedAccount(h.dataDir, 'bob', OLD);
  }, 60_000);
  afterAll(async () => {
    await h?.close();
    await fsp.rm(tmp, { recursive: true, force: true });
  }, 60_000);

  it('keeps this browser, ends the others, and leaves the session alone when the current password is wrong', async () => {
    const here = await h.signIn('bob', OLD);
    const there = await h.signIn('bob', OLD);
    expect((await here.get('/_/api/me')).json()).toMatchObject({ passwordChange: true });
    const wrong = await here.post('/_/api/account/password', { current: 'nope nope nope', next: NEW });
    expect([wrong.status, wrong.json().code]).toEqual([403, 'cloud-password-wrong']);
    expect((await here.get('/_/api/me')).status).toBe(200);
    expect((await here.post('/_/api/account/password', { current: OLD, next: NEW }, { origin: 'https://evil.example' })).status).toBe(403);

    await new Promise((r) => setTimeout(r, 5)); // the sessions above are older than the load that brings the new hash
    const r = await here.post('/_/api/account/password', { current: OLD, next: NEW });
    expect([r.status, r.json()]).toEqual([200, { ok: true }]);
    const cookie = String(r.headers['set-cookie']).split(';')[0];
    expect(cookie).toMatch(/^hlg_session=[A-Za-z0-9_-]{43}$/);
    expect(cookie).not.toBe(here.cookie);
    await eventually(async () => expect((await there.get('/_/api/me')).status).toBe(401));
    await eventually(async () => expect((await here.get('/_/api/me')).status).toBe(401));
    expect((await h.request({ path: '/_/api/me', cookie })).status).toBe(200);
    expect((await h.tryPassword('bob', OLD)).status).toBe(401);
    expect((await h.tryPassword('bob', NEW)).status).toBe(200);
  });

  it('a user of acl.yaml has no such card and gets 409', async () => {
    const alice = await h.signIn('alice');
    expect((await alice.get('/_/api/me')).json()).not.toHaveProperty('passwordChange');
    const r = await alice.post('/_/api/account/password', { current: 'alice password', next: NEW });
    expect([r.status, r.json().code]).toEqual([409, 'not-available']);
  });
});
