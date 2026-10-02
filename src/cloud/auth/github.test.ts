import { createHash, randomBytes } from 'node:crypto';
import { startFakeGithub, type FakeGithub } from '../testing/fakeGithub';
import { callbackUrl, createGithubUserApi, GithubError } from './github';
import { testConfig } from './testConfig';

const SECRET = 'client-secret-value';
let gh: FakeGithub;
afterEach(async () => {
  await gh?.close();
});

async function setup(repos = 2) {
  gh = await startFakeGithub({
    users: [{ id: 7, login: 'Skmp', name: 'Stefanos', avatarUrl: 'https://avatars.example/7' }],
    clientId: 'Iv23test',
    clientSecret: SECRET,
    appId: 4242,
    installations: [
      { id: 10, account: 'skmp', repos: Array.from({ length: repos }, (_, i) => ({ id: 100 + i, name: `r${i}`, private: i % 2 === 0 })), users: [{ id: 7, push: true }] },
      { id: 11, account: 'band', repos: [{ id: 900, name: 'album' }], users: [{ id: 7, push: false }] },
    ],
  });
  const config = testConfig({ github: { ...testConfig().github, apiUrl: gh.url, webUrl: gh.url, gitUrl: gh.url } });
  return { config, api: createGithubUserApi({ config, secrets: { githubClientSecret: SECRET } }) };
}

async function signIn(api: ReturnType<typeof createGithubUserApi>, config: ReturnType<typeof testConfig>) {
  const verifier = randomBytes(64).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const url = new URL(api.authorizeUrl({ state: 'S', codeChallenge: challenge, redirectUri: callbackUrl(config) }));
  url.searchParams.set('login', 'skmp');
  const r = await fetch(url, { redirect: 'manual' });
  const code = new URL(r.headers.get('location')!).searchParams.get('code')!;
  return { code, verifier };
}

describe('GitHub user API (spec §13.3)', () => {
  it('builds the authorize URL with PKCE S256 and allow_signup=false; redirect_uri comes from public_url only', async () => {
    const config = testConfig({ publicUrl: 'https://halugraph.com', github: { ...testConfig().github, webUrl: 'https://github.com' } });
    expect(callbackUrl(config)).toBe('https://halugraph.com/_/auth/callback');
    const api = createGithubUserApi({ config, secrets: { githubClientSecret: SECRET } });
    const u = new URL(api.authorizeUrl({ state: 'st', codeChallenge: 'ch', redirectUri: callbackUrl(config) }));
    expect(u.origin + u.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_id: 'Iv23test',
      redirect_uri: 'https://halugraph.com/_/auth/callback',
      state: 'st',
      code_challenge: 'ch',
      code_challenge_method: 'S256',
      allow_signup: 'false',
    });
  });

  it('exchanges the code with the client secret and the verifier, then reads /user', async () => {
    const { config, api } = await setup();
    const { code, verifier } = await signIn(api, config);
    const tok = await api.exchangeCode({ code, codeVerifier: verifier, redirectUri: callbackUrl(config) });
    expect(tok.accessToken).toMatch(/^ghu_/);
    expect(tok.expiresInSec).toBe(28800);
    expect(await api.user(tok.accessToken)).toEqual({ id: 7, login: 'Skmp', name: 'Stefanos', avatarUrl: 'https://avatars.example/7' });
    const ex = gh.requests.find((r) => r.path === '/login/oauth/access_token')!;
    expect(new URLSearchParams(ex.body)).toEqual(
      new URLSearchParams({ client_id: 'Iv23test', client_secret: SECRET, code, redirect_uri: callbackUrl(config), code_verifier: verifier }),
    );
  });

  it('a refused exchange is an oauth error that names GitHub’s code and never the secret, code or verifier', async () => {
    const { config, api } = await setup();
    const { code, verifier } = await signIn(api, config);
    const err = await api.exchangeCode({ code, codeVerifier: 'x'.repeat(64), redirectUri: callbackUrl(config) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GithubError);
    expect((err as GithubError).kind).toBe('oauth');
    expect((err as Error).message).toContain('bad_verification_code');
    for (const s of [SECRET, code, verifier]) expect((err as Error).message).not.toContain(s);
  });

  it('an expired user token is a 401 error', async () => {
    const { api } = await setup();
    const t = gh.issueUserToken(7);
    gh.expireUserTokens(7);
    const err = (await api.user(t).catch((e: unknown) => e)) as GithubError;
    expect(err).toBeInstanceOf(GithubError);
    expect(err.status).toBe(401);
    expect(err.message).not.toContain(t);
  });

  it('pushableRepos lists only repositories with push permission, across pages', async () => {
    const { api } = await setup(150);
    const repos = await api.pushableRepos(gh.issueUserToken(7));
    expect(repos).toHaveLength(150);
    expect(repos[0]).toEqual({ id: 100, installationId: 10, owner: 'skmp', repo: 'r0', private: true, htmlUrl: `${gh.url}/skmp/r0`, defaultBranch: 'main' });
    expect(repos.some((r) => r.repo === 'album')).toBe(false);
  });

  it('pushableRepos fills defaultBranch from GitHub’s default_branch (spec §13.8), and leaves out one that is not a branch name', async () => {
    gh = await startFakeGithub({
      users: [{ id: 7, login: 'skmp' }],
      clientId: 'Iv23test',
      clientSecret: SECRET,
      appId: 4242,
      installations: [{ id: 10, account: 'skmp', repos: [{ id: 1, name: 'synth', defaultBranch: 'trunk' }, { id: 2, name: 'drums' }], users: [{ id: 7, push: true }] }],
    });
    const config = testConfig({ github: { ...testConfig().github, apiUrl: gh.url, webUrl: gh.url, gitUrl: gh.url } });
    const api = createGithubUserApi({ config, secrets: { githubClientSecret: SECRET } });
    const repos = await api.pushableRepos(gh.issueUserToken(7));
    expect(repos.map((r) => [r.repo, r.defaultBranch])).toEqual([
      ['synth', 'trunk'],
      ['drums', 'main'],
    ]);

    const stubConfig = testConfig({ github: { ...testConfig().github, apiUrl: 'http://gh.test' } });
    const bad: unknown[] = ['../x', '-x', 'a b', 'x.lock', '', 42, null, 'b'.repeat(300), 'HEAD'];
    const stub = (async (input: string | URL | Request) => {
      const u = new URL(String(input));
      if (u.pathname === '/user/installations') return Response.json({ installations: [{ id: 1, app_id: 4242 }] });
      return Response.json({
        repositories: [
          ...bad.map((b, i) => ({ id: 10 + i, name: `r${i}`, owner: { login: 'a' }, permissions: { push: true }, default_branch: b })),
          { id: 99, name: 'ok', owner: { login: 'a' }, permissions: { push: true }, default_branch: 'feature/ü-1' },
        ],
      });
    }) as typeof fetch;
    const out = await createGithubUserApi({ config: stubConfig, secrets: { githubClientSecret: SECRET }, fetch: stub }).pushableRepos('ghu_x');
    expect(out).toHaveLength(bad.length + 1);
    for (const r of out.slice(0, bad.length)) expect(r, r.repo).not.toHaveProperty('defaultBranch');
    expect(out[bad.length].defaultBranch).toBe('feature/ü-1');
  });

  it('pushableRepos skips installations of other apps', async () => {
    const config = testConfig({ github: { ...testConfig().github, apiUrl: 'http://gh.test' } });
    const fetchStub = (async (input: string | URL | Request) => {
      const u = new URL(String(input));
      if (u.pathname === '/user/installations')
        return Response.json({ total_count: 2, installations: [{ id: 1, app_id: 4242, account: { login: 'a' } }, { id: 2, app_id: 999, account: { login: 'b' } }] });
      if (u.pathname === '/user/installations/1/repositories')
        return Response.json({ total_count: 1, repositories: [{ id: 5, name: 'x', owner: { login: 'a' }, private: true, html_url: 'https://github.com/a/x', permissions: { push: true } }] });
      throw new Error(`unexpected ${u.pathname}`);
    }) as typeof fetch;
    const api = createGithubUserApi({ config, secrets: { githubClientSecret: SECRET }, fetch: fetchStub });
    expect(await api.pushableRepos('ghu_x')).toEqual([{ id: 5, installationId: 1, owner: 'a', repo: 'x', private: true, htmlUrl: 'https://github.com/a/x' }]);
  });

  it('times out a GitHub that does not answer', async () => {
    const config = testConfig();
    const hanging = ((_: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      })) as typeof fetch;
    const api = createGithubUserApi({ config, secrets: { githubClientSecret: SECRET }, fetch: hanging, timeoutMs: 30 });
    const err = (await api.user('ghu_x').catch((e: unknown) => e)) as GithubError;
    expect(err.kind).toBe('timeout');
  });

  it('refuses invalid answers and never follows redirects', async () => {
    const config = testConfig();
    const seen: RequestInit[] = [];
    let answer: () => Response = () => new Response('not json', { status: 200 });
    const stub = (async (_: unknown, init?: RequestInit) => {
      seen.push(init ?? {});
      return answer();
    }) as typeof fetch;
    const api = createGithubUserApi({ config, secrets: { githubClientSecret: SECRET }, fetch: stub });
    expect(((await api.user('ghu_x').catch((e: unknown) => e)) as GithubError).kind).toBe('invalid');
    answer = () => Response.json({ id: -1, login: 'x' });
    expect(((await api.user('ghu_x').catch((e: unknown) => e)) as GithubError).kind).toBe('invalid');
    answer = () => Response.json({ id: 1, login: '../evil' });
    expect(((await api.user('ghu_x').catch((e: unknown) => e)) as GithubError).kind).toBe('invalid');
    answer = () => Response.json({ access_token: 'bad token\r\nx: y', expires_in: 1 });
    expect(((await api.exchangeCode({ code: 'c', codeVerifier: 'v', redirectUri: 'r' }).catch((e: unknown) => e)) as GithubError).kind).toBe('invalid');
    answer = () => Response.json({ id: 1, login: 'big', pad: 'x'.repeat(2 * 1024 * 1024) });
    expect(((await api.user('ghu_x').catch((e: unknown) => e)) as GithubError).kind).toBe('invalid');
    expect(seen.every((i) => i.redirect === 'error')).toBe(true);
  });

  it('without a client secret (auth: password) the code exchange fails before anything is sent', async () => {
    let calls = 0;
    const stub = (async () => {
      calls++;
      return Response.json({});
    }) as unknown as typeof fetch;
    const api = createGithubUserApi({ config: testConfig({ auth: 'password' }), secrets: {}, fetch: stub });
    const err = (await api.exchangeCode({ code: 'c', codeVerifier: 'v', redirectUri: 'r' }).catch((e: unknown) => e)) as GithubError;
    expect(err).toBeInstanceOf(GithubError);
    expect(err.message).toMatch(/not configured/);
    expect(calls).toBe(0);
  });

  it('refuses a token that could inject a header before sending anything', async () => {
    let calls = 0;
    const stub = (async () => {
      calls++;
      return Response.json({});
    }) as typeof fetch;
    const api = createGithubUserApi({ config: testConfig(), secrets: { githubClientSecret: SECRET }, fetch: stub });
    await expect(api.user('ghu_x\r\nX-Evil: 1')).rejects.toThrow(GithubError);
    await expect(api.pushableRepos('')).rejects.toThrow(GithubError);
    expect(calls).toBe(0);
  });

  it('a network failure is an error without the URL’s query', async () => {
    const stub = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const api = createGithubUserApi({ config: testConfig(), secrets: { githubClientSecret: SECRET }, fetch: stub });
    const err = (await api.exchangeCode({ code: 'thecode', codeVerifier: 'v', redirectUri: 'r' }).catch((e: unknown) => e)) as GithubError;
    expect(err.kind).toBe('network');
    expect(err.message).not.toContain('thecode');
  });
});
