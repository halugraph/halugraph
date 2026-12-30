import { ASSISTANT_ROUTES, CLOUD_ROUTES, type ZIP_ROUTE_KEYS } from '../shared/cloudApi';
import { CloudApiError, adminCardPictureUrl, createCloudApi, routeRequest } from './api';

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
      const params = { slug: 's', id: '1', project: 'p', token: 't' };
      const r = routeRequest(key, params);
      // (auth: password) the password sign-in and the sign-up are the routes outside /_/api/ (spec §13.2)
      if (key === 'passwordSignIn') expect(r).toEqual({ method: 'POST', path: '/_/auth/password' });
      else if (key === 'signUp') expect(r).toEqual({ method: 'POST', path: '/_/auth/signup' });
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
      return json(200, {
        operation: { id: 'o', state: 'done' },
        project: {},
        repos: [],
        sessions: [],
        entries: [],
        redirect: '/a/',
        publish: { sites: [] },
        sites: [],
        blocks: [],
        batches: [],
        // (M7, zip) the check's and the mint's fields
        file: 'x.zip',
        tree: { entries: 1, bytes: 1 },
        history: null,
        limits: { entries: 1, bytes: 1 },
        url: '/_/api/downloads/t',
      });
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
    // publishing (spec §13.13)
    await api.publishSite('s', { compile: 'latest' });
    await api.unpublishSite('1');
    await api.setDefaultSite(null);
    await api.adminSites();
    await api.adminUnpublishSite(1, 'p');
    await api.adminPublishing(1, true);
    // (M7, zip; spec §13.15) the Download .zip dialog's check and mint
    await api.downloadCheck('s');
    await api.download('s', true);
    // (featured, spec §13.16) the artist profile, and the admin's pins
    await api.setArtist({ noFeature: false });
    await api.adminPinSite(1, 'p', { at: 1 });
    await api.adminUnpinSite(1, 'p');
    // (spec §13.3 Sign-up with a CD-Key) the password card, the admin's CD-Keys
    await api.changePassword({ current: 'a', next: 'b' });
    await api.adminCdKeys();
    await api.signUp({ key: 'k', login: 'l', password: 'p' });
    // previewHandoff (spec §13.7 Preview access): the project UI's Preview panel completes a hand-off for its own
    // frame (src/ui/cloud/client.ts); the dashboard never does.
    // (M7, zip; spec §13.15) downloadFile is a navigation and uploadZip an XHR with progress (uploadZip.ts): never this
    // fetch.
    // (featured) adminSiteCardPicture is a thumbnail's <img src> (adminCardPictureUrl): the browser loads it, never this
    // fetch.
    const notFetched: readonly string[] = ['previewHandoff', 'downloadFile', 'uploadZip', 'adminSiteCardPicture'] satisfies readonly ('previewHandoff' | 'adminSiteCardPicture' | (typeof ZIP_ROUTE_KEYS)[number])[];
    const expected = Object.keys(CLOUD_ROUTES).filter((k) => !notFetched.includes(k)).map((k) => {
      const r = routeRequest(k as keyof typeof CLOUD_ROUTES, { slug: 's', id: '1', project: 'p', token: 't' });
      return `${r.method} ${r.path}`;
    });
    expect([...seen].sort()).toEqual(expected.sort());
    const picture = routeRequest('adminSiteCardPicture', { id: '1', project: 'p' });
    expect(picture.method).toBe('GET');
    expect(adminCardPictureUrl(1, 'p')).toBe(picture.path);
  });
});

/** *(M7, spec §13.13)* Publishing: the user routes (the dashboard's site dialog and card) and the admin routes. */
describe('publishing routes (spec §13.13 API)', () => {
  const publish = { domain: 'halugraph.cc', siteUrl: 'https://alice.halugraph.cc/', maxSites: 10, maxSiteBytes: 100 * 1024 ** 2, maxSiteFiles: 5000, usedBytes: 0, sites: [] };
  const adminSites = { sites: [], blocks: [], totalBytes: 0, quarantinedBytes: 0, diskFreeBytes: null, diskFreeInodes: null, storage: 'ok' };
  const op = { id: 'op9', kind: 'publish', state: 'running', startedAt: '2026-10-02T00:00:00Z', progress: 'Starting your workspace…' };

  function answering() {
    return fakeFetch((r) => {
      if (r.url.endsWith('/publish') && r.url.startsWith('/_/api/projects/')) return json(202, { operation: op });
      if (r.url.startsWith('/_/api/admin/')) return json(200, adminSites);
      return json(200, { publish });
    });
  }

  it('sends each method and body as CLOUD_ROUTES says (ids URL-encoded; empty bodies are {})', async () => {
    const f = answering();
    const api = createCloudApi({ fetch: f.fn });
    expect(await api.publishSite('neon-synth', { compile: 'latest' })).toEqual(op);
    expect(await api.publishSite('neon-synth', { compile: '20261002-101500', makeDefault: true })).toEqual(op);
    expect(await api.unpublishSite('0123456789ab')).toEqual(publish);
    expect(await api.setDefaultSite('0123456789ab')).toEqual(publish);
    expect(await api.setDefaultSite(null)).toEqual(publish);
    expect(await api.adminSites()).toEqual(adminSites);
    expect(await api.adminUnpublishSite(1002, '0123456789ab')).toEqual(adminSites);
    expect(await api.adminUnpublishSite(1002, 'a/b', 'phishing page ✋')).toEqual(adminSites);
    expect(await api.adminPublishing(1002, true, 'spam')).toEqual(adminSites);
    expect(await api.adminPublishing(1002, false)).toEqual(adminSites);
    expect(f.calls.map((c) => `${c.method} ${c.url} ${c.body ?? ''}`)).toEqual([
      'POST /_/api/projects/neon-synth/publish {"compile":"latest"}',
      'POST /_/api/projects/neon-synth/publish {"compile":"20261002-101500","makeDefault":true}',
      'POST /_/api/sites/0123456789ab/unpublish {}',
      'POST /_/api/sites/default {"projectId":"0123456789ab"}',
      'POST /_/api/sites/default {"projectId":null}',
      'GET /_/api/admin/sites ',
      'POST /_/api/admin/users/1002/sites/0123456789ab/unpublish {}',
      'POST /_/api/admin/users/1002/sites/a%2Fb/unpublish {"reason":"phishing page ✋"}',
      'POST /_/api/admin/users/1002/publishing {"blocked":true,"reason":"spam"}',
      'POST /_/api/admin/users/1002/publishing {"blocked":false}',
    ]);
    for (const c of f.calls.filter((x) => x.method === 'POST')) expect(c.headers['content-type']).toBe('application/json');
  });

  it('sends only the keys of the contract (the gateway refuses unknown ones) and no empty reason', async () => {
    const f = answering();
    const api = createCloudApi({ fetch: f.fn });
    await api.publishSite('s', { compile: 'latest', makeDefault: false, extra: 1 } as never);
    await api.adminUnpublishSite(1, 'p', '');
    await api.adminPublishing(1, true, '   ');
    expect(f.calls.map((c) => c.body)).toEqual(['{"compile":"latest","makeDefault":false}', '{}', '{"blocked":true}']);
  });

  it('refuses an answer of the wrong shape (no operation, no publish, no sites)', async () => {
    const api = createCloudApi({ fetch: fakeFetch(() => json(200, { ok: true })).fn });
    await expect(api.publishSite('s', { compile: 'latest' })).rejects.toThrow(/unexpected answer/);
    await expect(api.unpublishSite('p')).rejects.toThrow(/unexpected answer/);
    await expect(api.setDefaultSite(null)).rejects.toThrow(/unexpected answer/);
    await expect(api.adminSites()).rejects.toThrow(/unexpected answer/);
    await expect(api.adminUnpublishSite(1, 'p')).rejects.toThrow(/unexpected answer/);
    await expect(api.adminPublishing(1, false)).rejects.toThrow(/unexpected answer/);
  });

  it("keeps the gateway's refusal: code, message, hint (403 publish-blocked, 409 too-many-sites, 404 publishing off)", async () => {
    const blocked = 'The administrator turned publishing off for your account. Your published sites are offline.';
    const f = fakeFetch((r) =>
      r.url.includes('/publish')
        ? json(403, { error: 'publishing is off for your account', hint: blocked, code: 'publish-blocked' })
        : r.url.endsWith('/default')
          ? json(409, { error: 'you have published 10 projects (the most is 10) — unpublish one first', code: 'too-many-sites' })
          : json(404, { error: 'not found' }),
    );
    const api = createCloudApi({ fetch: f.fn });
    await expect(api.publishSite('s', { compile: 'latest' })).rejects.toMatchObject({ status: 403, code: 'publish-blocked', hint: blocked });
    await expect(api.setDefaultSite('p')).rejects.toMatchObject({ status: 409, code: 'too-many-sites' });
    await expect(api.adminSites()).rejects.toMatchObject({ status: 404 });
  });
});

/** *(featured, spec §13.16 API)* The artist profile (a user route) and the admin's pins; the thumbnail's address. */
describe('Featured works routes (spec §13.16 API)', () => {
  const publish = { domain: 'halugraph.cc', siteUrl: 'https://alice.halugraph.cc/', maxSites: 10, maxSiteBytes: 1, maxSiteFiles: 1, usedBytes: 0, sites: [], artist: { shownName: 'Alice', noFeature: true } };
  const adminSites = { sites: [], blocks: [], totalBytes: 0, quarantinedBytes: 0, diskFreeBytes: null, diskFreeInodes: null, storage: 'ok', featured: { url: 'https://halugraph.cc/', max: 50, live: false, storage: 'ok', waiting: 0, pins: [] } };
  const answering = () => fakeFetch((r) => (r.url.startsWith('/_/api/admin/') ? json(200, adminSites) : json(200, { publish })));

  it('sends each method and body as CLOUD_ROUTES says: only the keys given, null to clear, ids URL-encoded', async () => {
    const f = answering();
    const api = createCloudApi({ fetch: f.fn });
    expect(await api.setArtist({ artistName: 'Ann Lee ✨', homepage: 'https://ann.example/' })).toEqual(publish);
    expect(await api.setArtist({ artistName: null })).toEqual(publish);
    expect(await api.setArtist({ homepage: null, noFeature: true })).toEqual(publish);
    expect(await api.setArtist({})).toEqual(publish);
    expect(await api.adminPinSite(1002, 'b0b000000001', {})).toEqual(adminSites);
    expect(await api.adminPinSite(1002, 'b0b000000001', { build: '20261002-101500' })).toEqual(adminSites);
    expect(await api.adminPinSite(1002, 'b0b000000001', { approve: true, build: '20261002-101500' })).toEqual(adminSites);
    expect(await api.adminPinSite(1002, 'a/b', { at: 3 })).toEqual(adminSites);
    expect(await api.adminPinSite(1002, 'b0b000000001', { at: 1, build: '20261002-101500' })).toEqual(adminSites);
    expect(await api.adminUnpinSite(1002, 'b0b000000001')).toEqual(adminSites);
    expect(f.calls.map((c) => `${c.method} ${c.url} ${c.body ?? ''}`)).toEqual([
      'POST /_/api/artist {"artistName":"Ann Lee ✨","homepage":"https://ann.example/"}',
      'POST /_/api/artist {"artistName":null}',
      'POST /_/api/artist {"homepage":null,"noFeature":true}',
      'POST /_/api/artist {}',
      'POST /_/api/admin/users/1002/sites/b0b000000001/pin {}',
      'POST /_/api/admin/users/1002/sites/b0b000000001/pin {"build":"20261002-101500"}',
      'POST /_/api/admin/users/1002/sites/b0b000000001/pin {"approve":true,"build":"20261002-101500"}',
      'POST /_/api/admin/users/1002/sites/a%2Fb/pin {"at":3}',
      'POST /_/api/admin/users/1002/sites/b0b000000001/pin {"at":1,"build":"20261002-101500"}',
      'POST /_/api/admin/users/1002/sites/b0b000000001/unpin {}',
    ]);
    for (const c of f.calls) expect(c.headers['content-type']).toBe('application/json');
  });

  it('sends only the keys of the contract (the gateway refuses unknown ones): no undefined, no approve but true, no stray key', async () => {
    const f = answering();
    const api = createCloudApi({ fetch: f.fn });
    await api.setArtist({ artistName: undefined, homepage: 'https://a.example/', noFeature: undefined, shownName: 'x' } as never);
    await api.setArtist({ noFeature: 'yes' } as never);
    await api.adminPinSite(1, 'p', { at: undefined, approve: false, build: undefined, extra: 1 } as never);
    await api.adminPinSite(1, 'p', { at: '2', build: 7 } as never);
    expect(f.calls.map((c) => c.body)).toEqual(['{"homepage":"https://a.example/"}', '{}', '{}', '{}']);
  });

  it('refuses an answer of the wrong shape (no publish, no sites)', async () => {
    const api = createCloudApi({ fetch: fakeFetch(() => json(200, { ok: true })).fn });
    await expect(api.setArtist({ noFeature: true })).rejects.toThrow(/unexpected answer/);
    await expect(api.adminPinSite(1, 'p', { at: 1 })).rejects.toThrow(/unexpected answer/);
    await expect(api.adminUnpinSite(1, 'p')).rejects.toThrow(/unexpected answer/);
  });

  it("keeps the gateway's refusal: code, message, hint (400 bad-request, 409 build-changed / feature-opt-out / too-many-pins, 503 featured-unavailable, 404 off)", async () => {
    const answers: Record<string, Response> = {};
    const f = fakeFetch((r) => answers[r.url] ?? json(404, { error: 'not found' }));
    const api = createCloudApi({ fetch: f.fn });
    answers['/_/api/artist'] = json(400, { error: 'that artist name cannot be used', hint: 'this name is reserved: it looks like halugraph or its staff', code: 'bad-request' });
    await expect(api.setArtist({ artistName: 'Security Team' })).rejects.toMatchObject({ status: 400, code: 'bad-request', hint: 'this name is reserved: it looks like halugraph or its staff' });
    for (const [status, code, error] of [
      [409, 'build-changed', 'bob/drum-kit was republished since this page loaded — look at the new build first'],
      [409, 'feature-opt-out', 'bob asked not to feature their works'],
      [409, 'too-many-pins', '50 works are pinned — the most is 50; unpin one first'],
      [503, 'featured-unavailable', 'featured.json is damaged'],
    ] as const) {
      answers['/_/api/admin/users/1/sites/p/pin'] = json(status, { error, code });
      await expect(api.adminPinSite(1, 'p', { build: '20261002-101500' })).rejects.toMatchObject({ status, code, message: error });
    }
    await expect(api.adminUnpinSite(1, 'p')).rejects.toMatchObject({ status: 404 });
  });

  it("adminCardPictureUrl is the card-picture route's path, ids URL-encoded (an <img src> on the public host)", () => {
    expect(adminCardPictureUrl(1002, 'b0b000000001')).toBe('/_/api/admin/users/1002/sites/b0b000000001/card-picture');
    expect(adminCardPictureUrl(7, 'a/b?c')).toBe('/_/api/admin/users/7/sites/a%2Fb%3Fc/card-picture');
  });

  it('adminCardPictureUrl names the build it shows: a new build is a new address, so the browser never reuses the old picture', () => {
    // browsers reuse an image already in the document for the same address, whatever its no-store (R4-1)
    expect(adminCardPictureUrl(1002, 'b0b000000001', '20261001-101500')).toBe('/_/api/admin/users/1002/sites/b0b000000001/card-picture?build=20261001-101500');
    expect(adminCardPictureUrl(1002, 'b0b000000001', '20261009-120000')).not.toBe(adminCardPictureUrl(1002, 'b0b000000001', '20261001-101500'));
    // never a raw character in the query
    expect(adminCardPictureUrl(7, 'p', 'a&b c#d')).toBe('/_/api/admin/users/7/sites/p/card-picture?build=a%26b%20c%23d');
    // no build known: the plain route
    expect(adminCardPictureUrl(7, 'p', undefined)).toBe('/_/api/admin/users/7/sites/p/card-picture');
    expect(adminCardPictureUrl(7, 'p', '')).toBe('/_/api/admin/users/7/sites/p/card-picture');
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

/** *(M7, zip; spec §13.15)* Download .zip (the check and the mint) and the New project upload's `PUT`. */
describe('Download .zip and the .zip upload (spec §13.15)', () => {
  const CHECK = { file: 'my-synth-20261002-1200.zip', tree: { entries: 3, bytes: 10 }, history: { entries: 2, bytes: 5 }, limits: { entries: 200_000, bytes: 2_000_000_000 } };

  it('downloadCheck POSTs {}; download POSTs only {history}; both answers are checked', async () => {
    const f = fakeFetch((r) => (r.url.endsWith('/check') ? json(200, CHECK) : json(200, { url: '/_/api/downloads/abc', file: 'x.zip' })));
    const api = createCloudApi({ fetch: f.fn });
    expect(await api.downloadCheck('my-synth')).toEqual(CHECK);
    expect(await api.download('my-synth', false)).toEqual({ url: '/_/api/downloads/abc', file: 'x.zip' });
    expect(f.calls.map((c) => `${c.method} ${c.url} ${c.body}`)).toEqual(['POST /_/api/projects/my-synth/download/check {}', 'POST /_/api/projects/my-synth/download {"history":false}']);
    for (const c of f.calls) expect(c.headers['content-type']).toBe('application/json');
    const bad = createCloudApi({ fetch: fakeFetch(() => json(200, { nope: 1 })).fn });
    await expect(bad.download('a', true)).rejects.toThrow(/unexpected answer/);
  });

  it("a 429 keeps the gateway's own words for the download routes (they say which limit and when), with Retry-After", async () => {
    const f = fakeFetch(() => json(429, { error: 'your downloads for today are used up (10 GB a day) — try again in 5 hours', code: 'cloud-rate-limited' }, { 'retry-after': '18000' }));
    const api = createCloudApi({ fetch: f.fn });
    const err = (await api.download('a', true).catch((e: unknown) => e)) as CloudApiError;
    expect(err).toMatchObject({ status: 429, message: 'your downloads for today are used up (10 GB a day) — try again in 5 hours', retryAfterSec: 18000, code: 'cloud-rate-limited' });
    // other routes keep the generic sentence
    const other = (await api.stopProject('a').catch((e: unknown) => e)) as CloudApiError;
    expect(other.message).toBe('Too many requests — try again in 18000 s.');
    // a 429 without words gets the generic one too
    const bare = createCloudApi({ fetch: fakeFetch(() => json(429, {}, { 'retry-after': '120' })).fn });
    expect(((await bare.downloadCheck('a').catch((e: unknown) => e)) as CloudApiError).message).toBe('Too many requests — try again in 120 s.');
  });
});

/**
 * *(halugraph AI, spec §13.17)* `GET /_/api/me`'s `ai` and `GET /_/api/admin/overview`'s `ai` (the card and each row's):
 * a malformed one is dropped and the rest of the answer kept — the cards never show a half-read figure.
 */
describe('(halugraph AI) me() and adminOverview() drop a malformed ai, keep the rest', () => {
  const ME = { user: { id: 1001, login: 'alice', role: 'user', limits: {} }, workspace: { status: 'running' }, usage: null, projects: [], githubAuthorized: true, githubInstallUrl: '', notices: [] };
  const AI = { model: 'gemini-3.8-flash', usedMicroUsd: 420_000, budgetMicroUsd: 5_000_000, resetsAt: '2026-10-12T00:00:00.000Z' };
  const meWith = async (ai: unknown) => {
    const api = createCloudApi({ fetch: fakeFetch(() => json(200, { ...ME, ai })).fn });
    return api.me();
  };

  it('keeps a well-formed ai (with a problem and the last error)', async () => {
    const ai = { ...AI, problem: { code: 'budget-user', text: 'Your halugraph AI budget for today is used up; it resets at 00:00 UTC. You can still use your own AI.' }, lastError: { code: 'budget-request', text: 'This step needs more.', at: '2026-10-11T18:00:00.000Z' } };
    expect((await meWith(ai)).ai).toEqual(ai);
  });

  it('keeps the models; a malformed list alone is left out, and the budget stays', async () => {
    const models = [{ model: 'gemini-3.8-flash', thinking: 'medium' }, { model: 'gemini-4-carbon', thinking: 'medium', costFactor: 2.7 }];
    expect((await meWith({ ...AI, models })).ai).toEqual({ ...AI, models });
    for (const bad of [[], 'x', [models[1]], [...models, models[1]]]) expect((await meWith({ ...AI, models: bad })).ai).toEqual(AI);
  });

  it.each([
    ['not an object', 'halugraph'],
    ['null', null],
    ['an array', [AI]],
    ['a model that is not a Gemini id', { ...AI, model: 'models/gemini-3.8-flash' }],
    ['a negative use', { ...AI, usedMicroUsd: -1 }],
    ['a fractional budget', { ...AI, budgetMicroUsd: 5.5 }],
    ['a budget as a string', { ...AI, budgetMicroUsd: '5000000' }],
    ['a reset that is not an instant', { ...AI, resetsAt: 'tomorrow' }],
    ['an unknown problem code', { ...AI, problem: { code: 'budget-request', text: 'x' } }],
    ['a problem text with a control character', { ...AI, problem: { code: 'off', text: 'off\u0007' } }],
    ['a problem text over 500 characters', { ...AI, problem: { code: 'off', text: 'x'.repeat(501) } }],
    ['a last error without a time', { ...AI, lastError: { code: 'budget-request', text: 'x' } }],
  ])('drops %s, keeps the rest of me', async (_what, ai) => {
    const me = await meWith(ai);
    expect(me).not.toHaveProperty('ai');
    expect(me.user.login).toBe('alice');
    expect(me.workspace.status).toBe('running');
  });

  const OVERVIEW = {
    users: [
      { id: 1001, login: 'alice', role: 'admin', inAcl: true, workspace: { status: 'running' }, usage: null, projects: 1, ai: { usedMicroUsd: 420_000, budgetMicroUsd: 5_000_000, requests: 31, listening: true } },
      { id: 1002, login: 'bob', role: 'user', inAcl: true, workspace: { status: 'stopped' }, usage: null, projects: 0, ai: { usedMicroUsd: 0, budgetMicroUsd: 5_000_000, requests: 0 } },
    ],
    acl: { ok: true, path: '/etc/halugraph/acl.yaml', loadedAt: '2026-10-11T08:00:00Z', users: 2 },
    host: { diskFreeBytes: 1, memAvailableBytes: 1, loadAvg: [0, 0, 0], runningWorkspaces: 1, allocatedBytes: 0, budgetBytes: 1 },
    ai: {
      service: 'running',
      on: false,
      reason: 'no price for gemini-3.8-flash on 2026-10-11',
      model: 'gemini-3.8-flash',
      day: '2026-10-11',
      usedMicroUsd: 420_000,
      budgetMicroUsd: 15_000_000,
      requests: 31,
      users: 1,
      chargedAsReserved: { requests: 1, microUsd: 123_072 },
      estimateBelowActual: 0,
      upstreamProblem: { at: '2026-10-11T17:00:00.000Z', text: 'Google answered with a redirect' },
    },
  };
  const overviewWith = async (patch: (o: typeof OVERVIEW) => unknown) => {
    const body = patch(structuredClone(OVERVIEW));
    return createCloudApi({ fetch: fakeFetch(() => json(200, body)).fn }).adminOverview();
  };

  it('keeps a well-formed overview ai and row ai', async () => {
    const o = await overviewWith((x) => x);
    expect(o).toEqual(OVERVIEW);
  });

  it("keeps the use per model; a malformed list alone is left out, and the card's figures stay", async () => {
    const use = (model: string, extra: object = {}) => ({ model, thinking: 'medium', usedMicroUsd: 1, requests: 1, ...extra });
    const withModels = (models: unknown) => overviewWith((o) => ({ ...o, ai: { ...o.ai, models } }));
    for (const ok of [[], [use('gemini-3.8-flash')], [use('gemini-helium'), use('gemini-4-carbon')]]) expect((await withModels(ok)).ai).toEqual({ ...OVERVIEW.ai, models: ok });
    const many = Array.from({ length: 17 }, (_, i) => use(`gemini-${i}`));
    for (const bad of [null, 'x', [use('x')], [use('gemini-1'), use('gemini-1')], [use('gemini-1', { requests: -1 })], [use('gemini-1', { thinking: 'much' })], many]) expect((await withModels(bad)).ai, JSON.stringify(bad)?.slice(0, 80)).toEqual(OVERVIEW.ai);
  });

  it.each([
    ['an unknown service state', (o: any) => ((o.ai.service = 'stopped'), o)],
    ['on as a string', (o: any) => ((o.ai.on = 'yes'), o)],
    ['a model that is not a Gemini id', (o: any) => ((o.ai.model = 'claude-x'), o)],
    ['a day that is not a day', (o: any) => ((o.ai.day = '2026-02-30'), o)],
    ['a negative total', (o: any) => ((o.ai.usedMicroUsd = -5), o)],
    ['no requests count', (o: any) => (delete o.ai.requests, o)],
    ['charged as reserved without its amount', (o: any) => ((o.ai.chargedAsReserved = { requests: 1 }), o)],
    ['a fractional input-above-the-bound count', (o: any) => ((o.ai.estimateBelowActual = 0.5), o)],
    ['a reason with a line break', (o: any) => ((o.ai.reason = 'off\nnow'), o)],
    ["Google's problem without a time", (o: any) => ((o.ai.upstreamProblem = { text: 'x' }), o)],
  ])('drops the card\'s ai with %s (the rest kept)', async (_what, patch) => {
    const o = await overviewWith(patch);
    expect(o).not.toHaveProperty('ai');
    expect(o.users.map((u) => u.login)).toEqual(['alice', 'bob']);
    expect(o.users[0].ai).toEqual(OVERVIEW.users[0].ai);
  });

  it.each([
    ['a negative use', { usedMicroUsd: -1, budgetMicroUsd: 5_000_000, requests: 0 }],
    ['a budget as a string', { usedMicroUsd: 0, budgetMicroUsd: '5', requests: 0 }],
    ['listening as a string', { usedMicroUsd: 0, budgetMicroUsd: 5_000_000, requests: 0, listening: 'yes' }],
    ['not an object', 7],
  ])("drops a row's ai with %s (the row and the other rows kept)", async (_what, ai) => {
    const o = await overviewWith((x) => ((x.users[1].ai = ai as never), x));
    expect(o.users[1]).not.toHaveProperty('ai');
    expect(o.users[1].login).toBe('bob');
    expect(o.users[0].ai).toEqual(OVERVIEW.users[0].ai);
    expect(o.ai).toEqual(OVERVIEW.ai);
  });

  it('an overview without ai stays without (no ai: in cloud.yaml)', async () => {
    const o = await overviewWith((x: any) => (delete x.ai, x.users.forEach((u: any) => delete u.ai), x));
    expect(o).not.toHaveProperty('ai');
    for (const u of o.users) expect(u).not.toHaveProperty('ai');
  });
});

describe('the password change and the CD-Keys (spec §13.3 Sign-up with a CD-Key)', () => {
  it('sends current and next only; a 403 is a wrong password, never "signed out"', async () => {
    const onSignedOut = vi.fn();
    let answer = json(200, { ok: true });
    const f = fakeFetch(() => answer);
    const api = createCloudApi({ fetch: f.fn, onSignedOut });
    await api.changePassword({ current: 'old one', next: 'new one', extra: 1 } as never);
    expect(f.calls[0]).toMatchObject({ method: 'POST', url: '/_/api/account/password', body: '{"current":"old one","next":"new one"}' });
    answer = json(403, { error: 'That is not your current password', code: 'cloud-password-wrong', field: 'current' });
    await expect(api.changePassword({ current: 'x', next: 'y' })).rejects.toMatchObject({ status: 403, code: 'cloud-password-wrong', message: 'That is not your current password', signedOut: false });
    expect(onSignedOut).not.toHaveBeenCalled();
    answer = json(429, { error: 'Too many attempts. Try again in 9 minute(s).', code: 'cloud-rate-limited' }, { 'retry-after': '540' });
    await expect(api.changePassword({ current: 'x', next: 'y' })).rejects.toMatchObject({ status: 429, message: 'Too many attempts. Try again in 9 minute(s).', retryAfterSec: 540 });
  });

  it('refuses an answer without batches', async () => {
    const good = { open: true, batches: [{ id: 'friends-1', note: 'friends', createdAt: 'x', keys: [] }] };
    for (const [body, ok] of [[good, true], [{ open: true }, false], [{ open: true, batches: [{ id: 'friends-1' }] }, false], [null, false]] as const) {
      const got = createCloudApi({ fetch: fakeFetch(() => json(200, body)).fn }).adminCdKeys();
      if (ok) expect(await got).toEqual(good);
      else await expect(got).rejects.toThrow('unexpected answer');
    }
  });
});

describe('signUp (spec §13.3 Sign-up with a CD-Key)', () => {
  it('sends the key, the login, the password and the return, nothing else; resolves the redirect', async () => {
    const f = fakeFetch(() => json(200, { redirect: '/bob/' }));
    const api = createCloudApi({ fetch: f.fn });
    expect(await api.signUp({ key: 'K', login: 'bob', password: 'p', return: '/x/', extra: 1 } as never)).toEqual({ redirect: '/bob/' });
    expect(f.calls[0]).toMatchObject({ method: 'POST', url: '/_/auth/signup', body: '{"key":"K","login":"bob","password":"p","return":"/x/"}' });
    await api.signUp({ key: 'K', login: 'bob', password: 'p' });
    expect(f.calls[1].body).toBe('{"key":"K","login":"bob","password":"p"}');
    await expect(createCloudApi({ fetch: fakeFetch(() => json(200, {})).fn }).signUp({ key: 'K', login: 'b', password: 'p' })).rejects.toThrow('no redirect');
  });

  it("a refusal keeps the gateway's words, code and field, also a 429 and a 503 with Retry-After", async () => {
    for (const [status, body, headers] of [
      [409, { error: 'This CD-Key has already been used. If it was you, sign in.', code: 'cloud-cdkey-used', field: 'key' }, {}],
      [429, { error: 'Too many attempts. Try again in 9 minute(s).', code: 'cloud-rate-limited' }, { 'retry-after': '540' }],
      [503, { error: 'Try again in a moment.', code: 'busy' }, { 'retry-after': '2' }],
    ] as const)
      await expect(createCloudApi({ fetch: fakeFetch(() => json(status, body, headers)).fn }).signUp({ key: 'K', login: 'b', password: 'p' })).rejects.toMatchObject({
        status,
        message: body.error,
        code: body.code,
        field: 'field' in body ? body.field : undefined,
        signedOut: false,
      });
  });
});

describe("(assistants, spec §13.19) the user's own assistants", () => {
  const list = { address: 'https://halugraph.com/_/mcp', assistants: [], max: 5 };
  const request = { id: 'r', name: 'Claude', returnHost: 'claude.ai', login: 'a', scopes: ['projects:read'] };

  it('covers every route of ASSISTANT_ROUTES and sends only what the contract has', async () => {
    const f = fakeFetch((r) => json(200, r.url.includes('/requests/') ? (r.method === 'GET' ? request : { redirect: 'https://claude.ai/' }) : list));
    const api = createCloudApi({ fetch: f.fn });
    expect(await api.assistants()).toEqual(list);
    expect(await api.assistantRequest('r/1')).toEqual(request);
    expect(await api.approveAssistant('r', { scopes: ['projects:read'], current: undefined })).toEqual({ redirect: 'https://claude.ai/' });
    await api.approveAssistant('r', { scopes: ['projects:read'], current: 'pw' });
    await api.refuseAssistant('r');
    expect(await api.disconnectAssistant('c')).toEqual(list);
    expect(f.calls.map((c) => `${c.method} ${c.url} ${c.body ?? ''}`)).toEqual([
      'GET /_/api/assistants ',
      'GET /_/api/assistants/requests/r%2F1 ',
      'POST /_/api/assistants/requests/r/approve {"scopes":["projects:read"]}',
      'POST /_/api/assistants/requests/r/approve {"scopes":["projects:read"],"current":"pw"}',
      'POST /_/api/assistants/requests/r/refuse {}',
      'DELETE /_/api/assistants/c {}',
    ]);
    expect(new Set(f.calls.map((c) => `${c.method} ${c.url.replace(/requests\/[^/]+/, 'requests/<id>').replace(/assistants\/c$/, 'assistants/<id>')}`))).toEqual(new Set(Object.values(ASSISTANT_ROUTES)));
  });

  it('refuses half an answer, and keeps the words of a 429 at Connect', async () => {
    for (const body of [{}, { address: 'x' }, { ...request, scopes: 'x' }]) {
      const api = createCloudApi({ fetch: fakeFetch(() => json(200, body)).fn });
      await expect(api.assistants()).rejects.toThrow(/unexpected answer/);
      await expect(api.assistantRequest('r')).rejects.toThrow(/unexpected answer/);
      await expect(api.approveAssistant('r', { scopes: [] })).rejects.toThrow(/unexpected answer/);
    }
    const api = createCloudApi({ fetch: fakeFetch(() => json(429, { error: 'Too many attempts. Try again in 5 minutes.' }, { 'retry-after': '300' })).fn });
    await expect(api.approveAssistant('r', { scopes: ['projects:read'] })).rejects.toThrow('Too many attempts. Try again in 5 minutes.');
  });
});
