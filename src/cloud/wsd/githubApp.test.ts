import { createPrivateKey, createPublicKey, verify } from 'node:crypto';
import { appJwt, createGithubApp, isValidRepoFullName } from './githubApp';
import { startMiniGithub, testAppKeys, type MiniGithub } from './testGithubApi';

const KEYS = testAppKeys();
const NOW = Date.UTC(2026, 9, 1, 12, 0, 0);
const clock = { now: () => NOW };

describe('GitHub App JWT (spec §13.8 step 4)', () => {
  it('is RS256, issued 60 s in the past, valid 9 minutes ahead, issued by the App id', () => {
    const jwt = appJwt(42, createPrivateKey(KEYS.privateKeyPem), NOW + 999);
    const [h, p, s] = jwt.split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(JSON.parse(Buffer.from(p, 'base64url').toString())).toEqual({ iat: NOW / 1000 - 60, exp: NOW / 1000 + 540, iss: '42' });
    expect(verify('RSA-SHA256', Buffer.from(`${h}.${p}`), createPublicKey(KEYS.publicKeyPem), Buffer.from(s, 'base64url'))).toBe(true);
  });

  it('refuses a key that is not an RSA PEM and an invalid App id', () => {
    expect(() => createGithubApp({ appId: 42, privateKeyPem: 'nope', apiUrl: 'http://x', clock })).toThrow(/PEM/);
    expect(() => createGithubApp({ appId: 0, privateKeyPem: KEYS.privateKeyPem, apiUrl: 'http://x', clock })).toThrow(/app_id/);
  });

  it('knows GitHub repository names', () => {
    for (const ok of ['skmp/synth', 'Some-Org/my.repo_2', 'skmp/.github']) expect(isValidRepoFullName(ok)).toBe(true);
    for (const bad of ['skmp', 'skmp/', '/x', 'skmp/..', 'skmp/.', 'skmp/x.git', 'a/b/c', '-x/y', 'skmp/x y', 'skmp/x%2f']) expect(isValidRepoFullName(bad)).toBe(false);
  });
});

describe('GitHub App calls against a fake GitHub', () => {
  let gh: MiniGithub;
  const repos = Array.from({ length: 230 }, (_, i) => ({ id: 1000 + i, fullName: `org/r${i}`, push: i !== 5 }));
  beforeEach(async () => {
    gh = await startMiniGithub({
      appId: 42,
      publicKeyPem: KEYS.publicKeyPem,
      users: [{ token: 'ghu_a', id: 7, login: 'skmp' }],
      installations: [{ id: 77, repos }],
    });
  });
  afterEach(async () => {
    await gh.close();
  });
  const app = () => createGithubApp({ appId: 42, privateKeyPem: KEYS.privateKeyPem, apiUrl: gh.url + '/', clock });

  it('GET /app with the JWT', async () => {
    expect(await app().appInfo()).toEqual({ id: 42, slug: 'halugraph', name: 'halugraph' });
    expect(gh.requests[0]).toMatchObject({ method: 'GET', path: '/app', authorization: expect.stringMatching(/^Bearer ey/) });
  });

  it('verifies the user and the push permission, following the repository pages', async () => {
    expect(await app().verifyUserCanPush('ghu_a', 7, 77, 1000 + 220)).toEqual({ ok: true, fullName: 'org/r220', private: true });
    expect(gh.requests.map((r) => r.path)).toEqual(['/user', '/user/installations/77/repositories?per_page=100&page=1', '/user/installations/77/repositories?per_page=100&page=2', '/user/installations/77/repositories?per_page=100&page=3']);
    expect(gh.requests.every((r) => r.authorization === 'Bearer ghu_a')).toBe(true);
    expect(await app().verifyUserCanPush('ghu_a', 7, 77, 1005)).toMatchObject({ ok: false, code: 'repo-missing' });
    expect(await app().verifyUserCanPush('ghu_a', 7, 77, 99)).toMatchObject({ ok: false, code: 'repo-missing' });
    expect(await app().verifyUserCanPush('ghu_a', 7, 78, 1000)).toMatchObject({ ok: false, code: 'repo-missing' });
    expect(await app().verifyUserCanPush('ghu_a', 8, 77, 1000)).toMatchObject({ ok: false, code: 'auth-failed' });
    expect(await app().verifyUserCanPush('ghu_nope', 7, 77, 1000)).toMatchObject({ ok: false, code: 'auth-required' });
    gh.failNext(/^\/user$/, 500);
    expect(await app().verifyUserCanPush('ghu_a', 7, 77, 1000)).toMatchObject({ ok: false, code: 'failed' });
  });

  it('never sends a malformed token or id', async () => {
    for (const t of ['', 'a b', 'x\r\nX-Evil: 1', 'é']) expect(await app().verifyUserCanPush(t, 7, 77, 1000)).toMatchObject({ ok: false, code: 'auth-required' });
    expect(await app().verifyUserCanPush('ghu_a', 7, 77, -1)).toMatchObject({ ok: false, code: 'failed' });
    await expect(app().installationToken(77, 0)).rejects.toThrow();
    await expect(app().revoke('x y')).rejects.toThrow();
    expect(gh.requests).toEqual([]);
  });

  it('mints a token for one repository with contents: write, and revokes it', async () => {
    const t = await app().installationToken(77, 1003);
    expect(t).toEqual({ token: expect.stringMatching(/^ghs_/), expiresAt: '2026-10-01T13:00:00Z' });
    expect(gh.minted).toEqual([{ token: t.token, installationId: 77, repoIds: [1003], permissions: { contents: 'write' } }]);
    await app().revoke(t.token);
    expect(gh.revoked).toEqual([t.token]);
    // revoking twice is fine (401: already gone)
    await app().revoke(t.token);
    await expect(app().installationToken(78, 1003)).rejects.toMatchObject({ status: 404 });
  });

  it('a read-only token (pull, import) asks for contents: read; nothing else is accepted', async () => {
    const t = await app().installationToken(77, 1003, 'read');
    expect(gh.minted).toEqual([{ token: t.token, installationId: 77, repoIds: [1003], permissions: { contents: 'read' } }]);
    await expect(app().installationToken(77, 1003, 'admin' as never)).rejects.toThrow(/access/);
    expect(gh.minted).toHaveLength(1);
  });

  it('an unreachable GitHub is a failure, not a hang', async () => {
    const dead = createGithubApp({ appId: 42, privateKeyPem: KEYS.privateKeyPem, apiUrl: 'http://127.0.0.1:1', clock, timeoutMs: 2000 });
    expect(await dead.verifyUserCanPush('ghu_a', 7, 77, 1000)).toMatchObject({ ok: false, code: 'failed' });
    await expect(dead.installationToken(77, 1000)).rejects.toThrow(/failed/);
  });
});
