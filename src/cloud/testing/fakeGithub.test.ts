import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { fakeClock } from '../auth/testTimers';
import { startFakeGithub, type FakeGithub, type FakeGithubOptions } from './fakeGithub';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const APP_ID = 4242;

function jwt(nowSec: number, o: { iss?: unknown; iat?: number; exp?: number; key?: typeof privateKey; alg?: string } = {}): string {
  const b = (x: unknown) => Buffer.from(JSON.stringify(x)).toString('base64url');
  const head = b({ alg: o.alg ?? 'RS256', typ: 'JWT' });
  const body = b({ iat: o.iat ?? nowSec - 60, exp: o.exp ?? nowSec + 540, iss: o.iss ?? String(APP_ID) });
  const s = createSign('RSA-SHA256');
  s.update(`${head}.${body}`);
  return `${head}.${body}.${s.sign(o.key ?? privateKey).toString('base64url')}`;
}

const CALLBACK = 'http://hlg.localhost:4100/_/auth/callback';
const verifier = randomBytes(64).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');

let gh: FakeGithub;
let clock: ReturnType<typeof fakeClock>;
async function start(over: Partial<FakeGithubOptions> = {}) {
  clock = fakeClock();
  gh = await startFakeGithub({
    users: [
      { id: 1, login: 'skmp', name: 'Stefanos' },
      { id: 2, login: 'artist' },
    ],
    clientId: 'Iv23test',
    clientSecret: 'shh',
    appId: APP_ID,
    appSlug: 'halugraph-test',
    appPublicKeyPem: PUBLIC_PEM,
    installations: [
      { id: 10, account: 'skmp', repos: [{ id: 100, name: 'synth' }, { id: 101, name: 'drums', private: false }], users: [{ id: 1, push: true }] },
      { id: 11, account: 'band', repos: [{ id: 110, name: 'album' }], users: [{ id: 1, push: false }, { id: 2, push: true }] },
    ],
    callbackUrl: CALLBACK,
    clock,
    ...over,
  });
}
afterEach(async () => {
  await gh?.close();
});

function authorizeUrl(q: Record<string, string> = {}) {
  const u = new URL('/login/oauth/authorize', gh.url);
  const p = { client_id: 'Iv23test', redirect_uri: CALLBACK, state: 'st4te', code_challenge: challenge, code_challenge_method: 'S256', allow_signup: 'false', ...q };
  for (const [k, v] of Object.entries(p)) u.searchParams.set(k, v);
  return u.href;
}

async function codeFor(login: string): Promise<string> {
  const r = await fetch(authorizeUrl({ login }), { redirect: 'manual' });
  expect(r.status).toBe(302);
  const loc = new URL(r.headers.get('location')!);
  expect(loc.origin + loc.pathname).toBe(CALLBACK);
  expect(loc.searchParams.get('state')).toBe('st4te');
  return loc.searchParams.get('code')!;
}

async function exchange(p: Record<string, string>) {
  const r = await fetch(`${gh.url}/login/oauth/access_token`, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: 'Iv23test', client_secret: 'shh', redirect_uri: CALLBACK, code_verifier: verifier, ...p }).toString(),
  });
  expect(r.status).toBe(200);
  return (await r.json()) as Record<string, unknown>;
}

const api = (path: string, token?: string, init: RequestInit = {}) =>
  fetch(`${gh.url}${path}`, { ...init, headers: { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) } });

describe('fake GitHub: OAuth (spec §13.11)', () => {
  it('shows a consent page with one button per user', async () => {
    await start();
    const r = await fetch(authorizeUrl());
    expect(r.status).toBe(200);
    const page = await r.text();
    expect(page).toContain('Authorize as skmp');
    expect(page).toContain('Authorize as artist');
    expect(page).toContain('name="code_challenge"');
  });

  it('?login= goes straight back with a code; ?deny=1 with error=access_denied', async () => {
    await start();
    expect(await codeFor('SKMP')).toMatch(/^[0-9a-f]{20}$/);
    const denied = await fetch(authorizeUrl({ deny: '1' }), { redirect: 'manual' });
    const loc = new URL(denied.headers.get('location')!);
    expect(loc.searchParams.get('error')).toBe('access_denied');
    expect(loc.searchParams.get('state')).toBe('st4te');
    expect(loc.searchParams.get('code')).toBeNull();
  });

  it('checks the client id, the registered callback and PKCE S256 before anything', async () => {
    await start();
    const cases: Record<string, string>[] = [{ client_id: 'other' }, { redirect_uri: 'http://evil.test/cb' }, { code_challenge_method: 'plain' }, { code_challenge: '' }, { redirect_uri: 'javascript:alert(1)' }];
    for (const q of cases) {
      const r = await fetch(authorizeUrl({ ...q, login: 'skmp' }), { redirect: 'manual' });
      expect(r.status, JSON.stringify(q)).toBe(400);
    }
  });

  it('exchanges a code once, with the right secret, redirect_uri and verifier', async () => {
    await start();
    const good = await exchange({ code: await codeFor('skmp') });
    expect(good).toMatchObject({ access_token: expect.stringMatching(/^ghu_/), expires_in: 28800, token_type: 'bearer' });
    const code = await codeFor('skmp');
    expect(await exchange({ code, client_secret: 'wrong' })).toMatchObject({ error: 'incorrect_client_credentials' });
    expect(await exchange({ code: await codeFor('skmp'), code_verifier: 'x'.repeat(64) })).toMatchObject({ error: 'bad_verification_code' });
    expect(await exchange({ code: await codeFor('skmp'), redirect_uri: 'http://hlg.localhost:4100/other' })).toMatchObject({ error: 'redirect_uri_mismatch' });
    const once = await codeFor('skmp');
    expect((await exchange({ code: once })).access_token).toBeTruthy();
    expect(await exchange({ code: once })).toMatchObject({ error: 'bad_verification_code' });
    expect(await exchange({ code: 'nope' })).toMatchObject({ error: 'bad_verification_code' });
  });

  it('codes expire after 10 minutes and user tokens after 8 hours (injected clock)', async () => {
    await start();
    const code = await codeFor('skmp');
    clock.advance(10 * 60_000);
    expect(await exchange({ code })).toMatchObject({ error: 'bad_verification_code' });
    const { access_token } = await exchange({ code: await codeFor('skmp') });
    expect((await api('/user', String(access_token))).status).toBe(200);
    clock.advance(8 * 3600_000);
    expect((await api('/user', String(access_token))).status).toBe(401);
  });

  it('accepts a JSON body and answers form-encoded without Accept: application/json', async () => {
    await start();
    const r = await fetch(`${gh.url}/login/oauth/access_token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: 'Iv23test', client_secret: 'shh', code: await codeFor('artist'), redirect_uri: CALLBACK, code_verifier: verifier }),
    });
    const form = new URLSearchParams(await r.text());
    expect(form.get('access_token')).toMatch(/^ghu_/);
  });
});

describe('fake GitHub: the user API', () => {
  it('GET /user, also after a rename', async () => {
    await start();
    const token = gh.issueUserToken(1);
    expect(await (await api('/user', token)).json()).toMatchObject({ id: 1, login: 'skmp', name: 'Stefanos' });
    gh.renameUser(1, 'skmp-renamed');
    expect(await (await api('/user', token)).json()).toMatchObject({ id: 1, login: 'skmp-renamed' });
    expect((await api('/user', 'ghu_unknown')).status).toBe(401);
    expect((await api('/user')).status).toBe(401);
    gh.expireUserTokens(1);
    expect((await api('/user', token)).status).toBe(401);
  });

  it('lists only the installations a user can access, with push per user', async () => {
    await start();
    const t1 = gh.issueUserToken(1);
    const t2 = gh.issueUserToken(2);
    const i1 = (await (await api('/user/installations', t1)).json()) as { total_count: number; installations: { id: number; app_id: number }[] };
    expect(i1.installations.map((i) => i.id)).toEqual([10, 11]);
    expect(i1.installations[0].app_id).toBe(APP_ID);
    const i2 = (await (await api('/user/installations', t2)).json()) as { installations: { id: number }[] };
    expect(i2.installations.map((i) => i.id)).toEqual([11]);
    const r = (await (await api('/user/installations/11/repositories', t1)).json()) as { repositories: { id: number; full_name: string; permissions: { push: boolean } }[] };
    expect(r.repositories).toEqual([expect.objectContaining({ id: 110, full_name: 'band/album', permissions: { admin: false, push: false, pull: true } })]);
    const r2 = (await (await api('/user/installations/11/repositories', t2)).json()) as { repositories: { permissions: { push: boolean } }[] };
    expect(r2.repositories[0].permissions.push).toBe(true);
    expect((await api('/user/installations/10/repositories', t2)).status).toBe(404);
    gh.setPush(11, 2, false);
    const r3 = (await (await api('/user/installations/11/repositories', t2)).json()) as { repositories: { permissions: { push: boolean } }[] };
    expect(r3.repositories[0].permissions.push).toBe(false);
  });

  it('serves default_branch: main unless the repository names another', async () => {
    await start({
      installations: [{ id: 30, account: 'skmp', repos: [{ id: 300, name: 'synth' }, { id: 301, name: 'drums', defaultBranch: 'trunk' }], users: [{ id: 1, push: true }] }],
    });
    const t = gh.issueUserToken(1);
    const r = (await (await api('/user/installations/30/repositories', t)).json()) as { repositories: { name: string; default_branch: string }[] };
    expect(r.repositories.map((x) => [x.name, x.default_branch])).toEqual([
      ['synth', 'main'],
      ['drums', 'trunk'],
    ]);
    expect(((await (await api('/repos/skmp/drums', t)).json()) as { default_branch: string }).default_branch).toBe('trunk');
  });

  it('paginates with per_page / page and a Link header', async () => {
    await start({
      installations: [{ id: 20, account: 'many', repos: Array.from({ length: 5 }, (_, i) => ({ id: 200 + i, name: `r${i}` })), users: [{ id: 1, push: true }] }],
    });
    const t = gh.issueUserToken(1);
    const p1 = await api('/user/installations/20/repositories?per_page=2', t);
    expect(p1.headers.get('link')).toMatch(/page=2>; rel="next"/);
    const j1 = (await p1.json()) as { total_count: number; repositories: { id: number }[] };
    expect(j1.total_count).toBe(5);
    expect(j1.repositories.map((r) => r.id)).toEqual([200, 201]);
    const p3 = await api('/user/installations/20/repositories?per_page=2&page=3', t);
    expect(p3.headers.get('link')).toBeNull();
    expect(((await p3.json()) as { repositories: { id: number }[] }).repositories.map((r) => r.id)).toEqual([204]);
  });

  it('a revoked installation disappears and its tokens stop working', async () => {
    await start();
    const t1 = gh.issueUserToken(1);
    const minted = (await (await api('/app/installations/10/access_tokens', jwt(Math.floor(clock.now() / 1000)), { method: 'POST', body: JSON.stringify({ repository_ids: [100] }) })).json()) as { token: string };
    expect(gh.tokenRepo(minted.token)).toBe('skmp/synth');
    gh.revokeInstallation(10);
    const i1 = (await (await api('/user/installations', t1)).json()) as { installations: { id: number }[] };
    expect(i1.installations.map((i) => i.id)).toEqual([11]);
    expect((await api('/user/installations/10/repositories', t1)).status).toBe(404);
    expect(gh.tokenRepo(minted.token)).toBeNull();
    expect((await api('/app/installations/10/access_tokens', jwt(Math.floor(clock.now() / 1000)), { method: 'POST', body: '{}' })).status).toBe(404);
  });
});

describe('fake GitHub: the App API', () => {
  const now = () => Math.floor(clock.now() / 1000);

  it('GET /app with a valid RS256 JWT', async () => {
    await start();
    const r = await api('/app', jwt(now()));
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ id: APP_ID, slug: 'halugraph-test' });
  });

  it('refuses a JWT with another key, issuer, algorithm, an expired one or one longer than 10 minutes', async () => {
    await start();
    for (const [name, t] of [
      ['other key', jwt(now(), { key: other })],
      ['other iss', jwt(now(), { iss: '1' })],
      ['expired', jwt(now(), { iat: now() - 700, exp: now() - 100 })],
      ['too long', jwt(now(), { iat: now(), exp: now() + 601 })],
      ['future iat', jwt(now(), { iat: now() + 120, exp: now() + 600 })],
      ['alg none', jwt(now(), { alg: 'none' })],
      ['garbage', 'a.b.c'],
    ] as const) {
      expect((await api('/app', t)).status, name).toBe(401);
    }
    expect((await api('/app')).status).toBe(401);
  });

  it('mints installation tokens limited to the asked repositories; DELETE revokes them', async () => {
    await start();
    const r = await api('/app/installations/10/access_tokens', jwt(now()), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repository_ids: [100], permissions: { contents: 'write' } }),
    });
    expect(r.status).toBe(201);
    const j = (await r.json()) as { token: string; expires_at: string; permissions: unknown; repositories: { full_name: string }[] };
    expect(j.token).toMatch(/^ghs_/);
    expect(j.permissions).toEqual({ contents: 'write' });
    expect(j.repositories.map((x) => x.full_name)).toEqual(['skmp/synth']);
    expect(Date.parse(j.expires_at) - clock.now()).toBe(3600_000);
    expect(gh.tokenRepo(j.token)).toBe('skmp/synth');
    expect((await api('/repos/skmp/synth', j.token)).status).toBe(200);
    expect((await api('/repos/skmp/drums', j.token)).status).toBe(404);
    expect((await api('/installation/repositories', j.token)).status).toBe(200);
    const del = await api('/installation/token', j.token, { method: 'DELETE' });
    expect(del.status).toBe(204);
    expect(gh.tokenRepo(j.token)).toBeNull();
    expect((await api('/installation/token', j.token, { method: 'DELETE' })).status).toBe(401);
    expect(gh.installationTokens()).toEqual([expect.objectContaining({ token: j.token, installationId: 10, repoIds: [100], revoked: true })]);
  });

  it('refuses a repository of another installation, a foreign permission, and expires tokens after an hour', async () => {
    await start();
    expect((await api('/app/installations/10/access_tokens', jwt(now()), { method: 'POST', body: JSON.stringify({ repository_ids: [110] }) })).status).toBe(422);
    expect((await api('/app/installations/10/access_tokens', jwt(now()), { method: 'POST', body: JSON.stringify({ permissions: { administration: 'write' } }) })).status).toBe(422);
    expect((await api('/app/installations/99/access_tokens', jwt(now()), { method: 'POST', body: '{}' })).status).toBe(404);
    const { token } = (await (await api('/app/installations/10/access_tokens', jwt(now()), { method: 'POST', body: '{}' })).json()) as { token: string };
    clock.advance(3600_000);
    expect(gh.tokenRepo(token)).toBeNull();
  });

  it('GET /repos for a user sees only repositories of their installations', async () => {
    await start();
    const t2 = gh.issueUserToken(2);
    expect(await (await api('/repos/band/album', t2)).json()).toMatchObject({ full_name: 'band/album', permissions: { push: true } });
    expect((await api('/repos/skmp/synth', t2)).status).toBe(404);
    expect((await api('/repos/skmp/synth')).status).toBe(404);
  });
});

describe('fake GitHub: git hook and recording', () => {
  it('passes /<owner>/<repo>.git/* to the git handler, which can be set later', async () => {
    await start();
    expect((await fetch(`${gh.url}/skmp/synth.git/info/refs?service=git-upload-pack`)).status).toBe(404);
    const seen: string[] = [];
    gh.setGitHandler((req, res) => {
      seen.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('git');
      return true;
    });
    const r = await fetch(`${gh.url}/skmp/synth.git/info/refs?service=git-upload-pack`);
    expect(await r.text()).toBe('git');
    expect(seen).toEqual(['/skmp/synth.git/info/refs?service=git-upload-pack']);
  });

  it('records every request', async () => {
    await start();
    await api('/user', 'ghu_x');
    await fetch(`${gh.url}/login/oauth/access_token`, { method: 'POST', body: 'a=1' });
    expect(gh.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /user', 'POST /login/oauth/access_token']);
    expect(gh.requests[0].headers.authorization).toBe('Bearer ghu_x');
    expect(gh.requests[1].body).toBe('a=1');
  });

  it('serves its pages on the host it was asked for', async () => {
    await start({ host: 'github.localhost' });
    expect(gh.url).toMatch(/^http:\/\/github\.localhost:\d+$/);
  });

  it('unknown routes are 404 JSON', async () => {
    await start();
    const r = await api('/nope');
    expect(r.status).toBe(404);
    expect(await r.json()).toMatchObject({ message: 'Not Found' });
  });
});
