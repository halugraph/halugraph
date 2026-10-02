import { CLOUD_ROUTES } from '../shared/cloudApi';
import { CloudApiError, createCloudApi, routeRequest } from './api';

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
  credentials: RequestCredentials | undefined;
  cache: RequestCache | undefined;
}

function fakeFetch(answer: (r: Recorded) => Response | Promise<Response>) {
  const calls: Recorded[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => (headers[k] = v));
    const r: Recorded = { url: String(input), method: init.method ?? 'GET', headers, body: init.body as string | undefined, credentials: init.credentials, cache: init.cache };
    calls.push(r);
    return answer(r);
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

describe('routeRequest (CLOUD_ROUTES → method + path)', () => {
  it('fills and encodes parameters', () => {
    expect(routeRequest('renameProject', { slug: 'my-synth' })).toEqual({ method: 'POST', path: '/_/api/projects/my-synth/rename' });
    expect(routeRequest('endSession', { id: 'a/b?c' })).toEqual({ method: 'DELETE', path: '/_/api/sessions/a%2Fb%3Fc' });
    expect(routeRequest('adminStopWorkspace', { id: 1234567 })).toEqual({ method: 'POST', path: '/_/api/admin/users/1234567/stop' });
    expect(routeRequest('me')).toEqual({ method: 'GET', path: '/_/api/me' });
  });

  it('refuses a missing parameter (never a literal <slug> in a URL)', () => {
    expect(() => routeRequest('renameProject', {})).toThrow(/slug/);
  });

  it('every route of the contract parses', () => {
    for (const key of Object.keys(CLOUD_ROUTES) as (keyof typeof CLOUD_ROUTES)[]) {
      const params = { slug: 's', id: '1' };
      const r = routeRequest(key, params);
      // (auth: password) the password sign-in is the one route outside /_/api/ (spec §13.2)
      if (key === 'passwordSignIn') expect(r).toEqual({ method: 'POST', path: '/_/auth/password' });
      else expect(r.path.startsWith('/_/api/'), key).toBe(true);
      expect(r.path, key).not.toMatch(/[<>]/);
    }
  });
});

describe('createCloudApi', () => {
  it('GETs with JSON accept, same-origin credentials and no cache; no content type and no body', async () => {
    const f = fakeFetch(() => json(200, { sessions: [] }));
    const api = createCloudApi({ fetch: f.fn });
    expect(await api.sessions()).toEqual({ sessions: [] });
    expect(f.calls).toHaveLength(1);
    const c = f.calls[0];
    expect(c.url).toBe('/_/api/sessions');
    expect(c.method).toBe('GET');
    expect(c.headers.accept).toBe('application/json');
    expect(c.headers['content-type']).toBeUndefined();
    expect(c.body).toBeUndefined();
    expect(c.credentials).toBe('same-origin');
    expect(c.cache).toBe('no-store');
  });

  it('mutating requests are JSON (spec §13.3: Content-Type application/json, even DELETE and empty bodies)', async () => {
    const f = fakeFetch(() => json(200, {}));
    const api = createCloudApi({ fetch: f.fn });
    await api.endSession('pub1');
    await api.stopWorkspace();
    await api.trashProject('my-synth', 'my-synth');
    for (const c of f.calls) expect(c.headers['content-type']).toBe('application/json');
    expect(f.calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['DELETE', '/_/api/sessions/pub1', '{}'],
      ['POST', '/_/api/workspace/stop', '{}'],
      ['POST', '/_/api/projects/my-synth/trash', '{"confirm":"my-synth"}'],
    ]);
  });

  it('never sets Origin, cookies or authorization itself (the browser sends Origin; identity is the cookie)', async () => {
    const f = fakeFetch(() => json(200, {}));
    const api = createCloudApi({ fetch: f.fn });
    await api.emptyTrash();
    expect(Object.keys(f.calls[0].headers).sort()).toEqual(['accept', 'content-type']);
  });

  it('sends every body of the contract', async () => {
    const op = { id: 'op1', kind: 'create', state: 'running', startedAt: '2026-10-01T00:00:00Z' };
    const project = { id: 'p', slug: 'b', createdAt: '', url: '', previewBaseUrl: '', running: false };
    const f = fakeFetch((r) => {
      if (r.url.endsWith('/projects')) return json(202, { operation: op });
      if (r.url.includes('/rename') || r.url.includes('/rotate') || r.url.includes('/target')) return json(200, { project });
      if (r.url.includes('/operations/')) return json(200, { operation: { ...op, state: 'done' } });
      if (r.url.includes('/restart')) return json(202, { operation: { ...op, kind: 'restart' } });
      return json(200, {});
    });
    const api = createCloudApi({ fetch: f.fn });
    expect(await api.createProject({ slug: 'a', name: 'A ✨' })).toEqual(op);
    expect(await api.renameProject('a', 'b')).toEqual(project);
    expect(await api.rotatePreview('b')).toEqual(project);
    expect(await api.setTarget('b', 42)).toEqual(project);
    expect(await api.setTarget('b', null)).toEqual(project);
    expect((await api.operation('op1')).state).toBe('done');
    expect((await api.restartWorkspace())?.kind).toBe('restart');
    await api.stopProject('b');
    await api.endAllSessions();
    await api.adminEndSessions(7);
    await api.adminStopWorkspace(7);
    expect(f.calls.map((c) => `${c.method} ${c.url} ${c.body ?? ''}`)).toEqual([
      'POST /_/api/projects {"slug":"a","name":"A ✨"}',
      'POST /_/api/projects/a/rename {"to":"b"}',
      'POST /_/api/projects/b/preview/rotate {}',
      'PUT /_/api/projects/b/target {"repoId":42}',
      'PUT /_/api/projects/b/target {"repoId":null}',
      'GET /_/api/operations/op1 ',
      'POST /_/api/workspace/restart {}',
      'POST /_/api/projects/b/stop {}',
      'POST /_/api/sessions/end-all {}',
      'POST /_/api/admin/users/7/end-sessions {}',
      'POST /_/api/admin/users/7/stop {}',
    ]);
  });

  it('pages the audit log with the cursor', async () => {
    const f = fakeFetch(() => json(200, { entries: [], next: 'c2' }));
    const api = createCloudApi({ fetch: f.fn });
    await api.adminAudit();
    await api.adminAudit('c 1/x');
    expect(f.calls.map((c) => c.url)).toEqual(['/_/api/admin/audit', '/_/api/admin/audit?before=c+1%2Fx']);
  });

  it('a 401 means signed out: onSignedOut runs once per answer and the call rejects with signedOut', async () => {
    const f = fakeFetch(() => json(401, { error: 'signed out', hint: 'sign in again' }));
    const onSignedOut = vi.fn();
    const api = createCloudApi({ fetch: f.fn, onSignedOut });
    const err = await api.me().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CloudApiError);
    expect(err).toMatchObject({ status: 401, signedOut: true });
    expect(onSignedOut).toHaveBeenCalledTimes(1);
  });

  it('a 429 carries Retry-After in seconds and says when to try again', async () => {
    const f = fakeFetch(() => json(429, { error: 'too many requests' }, { 'retry-after': '7' }));
    const api = createCloudApi({ fetch: f.fn });
    const err = (await api.me().catch((e: unknown) => e)) as CloudApiError;
    expect(err.status).toBe(429);
    expect(err.retryAfterSec).toBe(7);
    expect(err.message).toMatch(/try again in 7 s/);
  });

  it('keeps the error, hint and code of an ApiError (e.g. 507 full, 409 auth-required)', async () => {
    const f = fakeFetch(() => json(507, { error: 'your workspace is full (49 of 50 GB)', hint: 'Delete old compiles', code: 'full' }));
    const api = createCloudApi({ fetch: f.fn });
    const err = (await api.createProject({ slug: 'x' }).catch((e: unknown) => e)) as CloudApiError;
    expect(err).toMatchObject({ status: 507, message: 'your workspace is full (49 of 50 GB)', hint: 'Delete old compiles', code: 'full' });
  });

  it('a non-JSON answer (an HTML error page, a proxy) is an error with the status, never parsed', async () => {
    const f = fakeFetch(() => new Response('<html>Bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } }));
    const api = createCloudApi({ fetch: f.fn });
    const err = (await api.me().catch((e: unknown) => e)) as CloudApiError;
    expect(err).toBeInstanceOf(CloudApiError);
    expect(err.status).toBe(502);
    expect(err.message).toMatch(/502/);
  });

  it('a 200 that is not JSON is an error too', async () => {
    const f = fakeFetch(() => new Response('<html>hi</html>', { status: 200, headers: { 'content-type': 'text/html' } }));
    const api = createCloudApi({ fetch: f.fn });
    await expect(api.me()).rejects.toBeInstanceOf(CloudApiError);
  });

  it('a network failure becomes a CloudApiError with status 0', async () => {
    const api = createCloudApi({
      fetch: (async () => {
        throw new TypeError('Failed to fetch');
      }) as unknown as typeof fetch,
    });
    const err = (await api.me().catch((e: unknown) => e)) as CloudApiError;
    expect(err).toBeInstanceOf(CloudApiError);
    expect(err.status).toBe(0);
    expect(err.message).toMatch(/could not reach halugraph/i);
  });

  it('me() refuses an answer without a user or projects', async () => {
    const f = fakeFetch(() => json(200, { user: null }));
    const api = createCloudApi({ fetch: f.fn });
    await expect(api.me()).rejects.toThrow(/unexpected answer/);
  });

  it('githubRepos returns the list; logout posts JSON', async () => {
    const repos = [{ id: 1, installationId: 2, owner: 'skmp', repo: 'r', private: true, htmlUrl: 'https://github.com/skmp/r' }];
    const f = fakeFetch((r) => (r.url.endsWith('/repos') ? json(200, { repos }) : json(200, { ok: true })));
    const api = createCloudApi({ fetch: f.fn });
    expect(await api.githubRepos()).toEqual(repos);
    await api.logout();
    expect(f.calls[1]).toMatchObject({ method: 'POST', url: '/_/api/logout', body: '{}' });
  });

  it('covers every route of CLOUD_ROUTES but the Preview panel\'s (the dashboard and admin page use the whole API)', async () => {
    const seen = new Set<string>();
    const f = fakeFetch((r) => {
      seen.add(`${r.method} ${r.url.split('?')[0]}`);
      if (r.url.endsWith('/me')) return json(200, { user: { login: 'a' }, projects: [], workspace: { status: 'stopped' } });
      return json(200, { operation: { id: 'o', state: 'done' }, project: {}, repos: [], sessions: [], entries: [], redirect: '/a/' });
    });
    const api = createCloudApi({ fetch: f.fn });
    await api.passwordSignIn({ login: 'a', password: 'p' });
    await api.me();
    await api.logout();
    await api.sessions();
    await api.endSession('1');
    await api.endAllSessions();
    await api.createProject({ slug: 's' });
    await api.renameProject('s', 't');
    await api.trashProject('s', 's');
    await api.stopProject('s');
    await api.rotatePreview('s');
    await api.setTarget('s', 1);
    await api.emptyTrash();
    await api.stopWorkspace();
    await api.restartWorkspace();
    await api.operation('1');
    await api.githubRepos();
    await api.adminOverview();
    await api.adminAudit();
    await api.adminStopWorkspace(1);
    await api.adminEndSessions(1);
    // previewHandoff (spec §13.7 Preview access): the project UI's Preview panel completes a hand-off for its own
    // frame (src/ui/cloud/client.ts); the dashboard never does
    const expected = Object.keys(CLOUD_ROUTES).filter((k) => k !== 'previewHandoff').map((k) => {
      const r = routeRequest(k as keyof typeof CLOUD_ROUTES, { slug: 's', id: '1' });
      return `${r.method} ${r.path}`;
    });
    expect([...seen].sort()).toEqual(expected.sort());
  });
});

/** *(M7, auth: password, spec §13.3)* `POST /_/auth/password` — the sign-in page's one call. */
describe('passwordSignIn', () => {
  it('POSTs the JSON {login, password, return} to /_/auth/password and resolves the redirect', async () => {
    const f = fakeFetch(() => json(200, { redirect: '/alice/my-synth/' }));
    const api = createCloudApi({ fetch: f.fn });
    await expect(api.passwordSignIn({ login: 'alice', password: 'pä ss wörd', return: '/alice/my-synth/' })).resolves.toEqual({ redirect: '/alice/my-synth/' });
    const c = f.calls[0];
    expect([c.method, c.url, c.headers['content-type'], c.credentials, c.cache]).toEqual(['POST', '/_/auth/password', 'application/json', 'same-origin', 'no-store']);
    expect(JSON.parse(c.body!)).toEqual({ login: 'alice', password: 'pä ss wörd', return: '/alice/my-synth/' });
  });

  it('sends no return when there is none', async () => {
    const f = fakeFetch(() => json(200, { redirect: '/alice/' }));
    await createCloudApi({ fetch: f.fn }).passwordSignIn({ login: 'alice', password: 'x' });
    expect(JSON.parse(f.calls[0].body!)).toEqual({ login: 'alice', password: 'x' });
  });

  it('a 401 is a wrong login or password — not "signed out": no trip to the sign-in page', async () => {
    const onSignedOut = vi.fn();
    const f = fakeFetch(() => json(401, { error: 'Wrong login or password', code: 'cloud-password-wrong' }));
    const err = await createCloudApi({ fetch: f.fn, onSignedOut }).passwordSignIn({ login: 'alice', password: 'nope' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CloudApiError);
    expect(err).toMatchObject({ status: 401, message: 'Wrong login or password', code: 'cloud-password-wrong', signedOut: false });
    expect(onSignedOut).not.toHaveBeenCalled();
    // a 401 without a body says the same
    const bare = await createCloudApi({ fetch: fakeFetch(() => new Response('', { status: 401 })).fn, onSignedOut }).passwordSignIn({ login: 'a', password: 'b' }).catch((e: unknown) => e);
    expect(bare).toMatchObject({ status: 401, message: 'Wrong login or password', code: 'cloud-password-wrong', signedOut: false });
    expect(onSignedOut).not.toHaveBeenCalled();
  });

  it.each([
    [30, 'Too many sign-in attempts — try again in 30 s.'],
    [300, 'Too many sign-in attempts — try again in 5 min.'],
    [61, 'Too many sign-in attempts — try again in 2 min.'],
  ])('a 429 (Retry-After %i) says when to try again', async (after, message) => {
    const f = fakeFetch(() => json(429, { error: 'too many requests', code: 'cloud-rate-limited' }, { 'retry-after': String(after) }));
    const err = await createCloudApi({ fetch: f.fn }).passwordSignIn({ login: 'a', password: 'b' }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 429, message, code: 'cloud-rate-limited', retryAfterSec: after });
  });

  it('a 503 busy (the password checks are queued full) says to try again in a moment, with Retry-After', async () => {
    const f = fakeFetch(() => json(503, { error: 'Too many sign-ins at once', code: 'busy' }, { 'retry-after': '5' }));
    const err = await createCloudApi({ fetch: f.fn }).passwordSignIn({ login: 'a', password: 'b' }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 503, message: 'Too many sign-ins at once — try again in 5 s.', code: 'busy', retryAfterSec: 5 });
  });

  it("a 503 cloud-acl-invalid shows the gateway's words and hint", async () => {
    const f = fakeFetch(() => json(503, { error: 'Sign-in is paused', hint: 'The administrator is fixing the user list.', code: 'cloud-acl-invalid' }));
    const err = await createCloudApi({ fetch: f.fn }).passwordSignIn({ login: 'a', password: 'b' }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 503, message: 'Sign-in is paused', hint: 'The administrator is fixing the user list.', code: 'cloud-acl-invalid' });
  });

  it('no connection, and an answer without a redirect, are errors of their own', async () => {
    const down = fakeFetch(() => {
      throw new TypeError('Failed to fetch');
    });
    await expect(createCloudApi({ fetch: down.fn }).passwordSignIn({ login: 'a', password: 'b' })).rejects.toMatchObject({ status: 0, message: /Could not reach halugraph/ });
    const odd = fakeFetch(() => json(200, { ok: true }));
    await expect(createCloudApi({ fetch: odd.fn }).passwordSignIn({ login: 'a', password: 'b' })).rejects.toMatchObject({ status: 200, message: /unexpected answer/ });
  });
});
