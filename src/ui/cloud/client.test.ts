import { CLOUD_ROUTES } from '../../shared/cloudApi';
import { ApiRequestError, type FetchLike } from '../api/client';
import { makeCloudMe } from '../test/fixtures';
import { createCloudClient, operationOf, PreviewHandoffError, type PreviewHandoffRefusal } from './client';

function mockFetch(responses: Array<{ status?: number; body?: unknown; text?: string }> = []) {
  const calls: { url: string; method: string; headers: Record<string, string>; body: unknown; credentials?: string }[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    calls.push({ url: String(input), method: init?.method ?? 'GET', headers, body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body, credentials: init?.credentials });
    const r = responses.shift() ?? { status: 200, body: {} };
    const text = r.text ?? (r.body === undefined ? '' : JSON.stringify(r.body));
    return new Response(text === '' ? null : text, { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetchImpl };
}

describe('cloud client (the gateway API, spec §13.2)', () => {
  it('GET /_/api/me — at the origin root, not under the project base, with the session cookie', async () => {
    const me = makeCloudMe();
    const { calls, fetchImpl } = mockFetch([{ body: me }]);
    await expect(createCloudClient({ fetch: fetchImpl }).me()).resolves.toEqual(me);
    expect(calls[0]).toMatchObject({ url: '/_/api/me', method: 'GET', credentials: 'same-origin' });
    expect(calls[0].headers['content-type']).toBeUndefined();
  });

  it('POST /_/api/workspace/restart sends JSON (the gateway refuses anything else)', async () => {
    const { calls, fetchImpl } = mockFetch([{ status: 202, body: { operation: { id: 'o1', kind: 'restart', state: 'running', startedAt: 'x' } } }]);
    const res = await createCloudClient({ fetch: fetchImpl }).restartWorkspace();
    expect(calls[0]).toMatchObject({ url: '/_/api/workspace/restart', method: 'POST', body: {} });
    expect(calls[0].headers['content-type']).toBe('application/json');
    expect(operationOf(res)?.id).toBe('o1');
  });

  it('GET /_/api/operations/<id> encodes the id', async () => {
    const { calls, fetchImpl } = mockFetch([{ body: { operation: { id: 'a/b', kind: 'start', state: 'done', startedAt: 'x' } } }]);
    await createCloudClient({ fetch: fetchImpl }).operation('a/b');
    expect(calls[0].url).toBe('/_/api/operations/a%2Fb');
  });

  it('a 401 ends the session (onUnauthorized) and throws', async () => {
    const onUnauthorized = vi.fn();
    const { fetchImpl } = mockFetch([{ status: 401, body: { error: 'signed out', hint: 'sign in' } }]);
    const e = (await createCloudClient({ fetch: fetchImpl, onUnauthorized })
      .me()
      .catch((x: unknown) => x)) as ApiRequestError;
    expect(e).toBeInstanceOf(ApiRequestError);
    expect(e.status).toBe(401);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('errors keep their body; network failures are status 0', async () => {
    const { fetchImpl } = mockFetch([{ status: 507, body: { error: 'your workspace is full (49 of 50 GB)', hint: 'Delete old compiles', code: 'full' } }, { status: 502, text: '<html>' }]);
    const client = createCloudClient({ fetch: fetchImpl });
    const full = (await client.restartWorkspace().catch((x: unknown) => x)) as ApiRequestError;
    expect(full.body).toEqual({ error: 'your workspace is full (49 of 50 GB)', hint: 'Delete old compiles', code: 'full' });
    const bad = (await client.me().catch((x: unknown) => x)) as ApiRequestError;
    expect(bad.status).toBe(502);
    const down = (await createCloudClient({
      fetch: async () => {
        throw new TypeError('Failed to fetch');
      },
    })
      .me()
      .catch((x: unknown) => x)) as ApiRequestError;
    expect(down.status).toBe(0);
  });

  it('a 200 with malformed JSON is an error', async () => {
    const { fetchImpl } = mockFetch([{ text: '{"user":' }]);
    await expect(createCloudClient({ fetch: fetchImpl }).me()).rejects.toBeInstanceOf(ApiRequestError);
  });

  describe('previewHandoff — the completion of a Preview frame hand-off (spec §13.7 Preview access)', () => {
    const req = { id: 'abcdefghijklmnop', h: 'A'.repeat(43), r: '/preview/latest/?x=1' };
    const callback = 'https://abcdefghijklmnop.halugraph-preview.com/_/preview-auth?t=1.x.y&r=%2Fpreview%2Flatest%2F';

    it('POSTs the JSON {id, h, r} to /_/api/preview-handoff (origin root, same-origin cookie, no cache) and returns {url}', async () => {
      const { calls, fetchImpl } = mockFetch([{ body: { url: callback } }]);
      await expect(createCloudClient({ fetch: fetchImpl }).previewHandoff(req)).resolves.toEqual({ url: callback });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ url: '/_/api/preview-handoff', method: 'POST', body: req, credentials: 'same-origin' });
      expect(calls[0].headers['content-type']).toBe('application/json');
    });

    it('sends exactly the three parameters, whatever else the caller passes', async () => {
      const { calls, fetchImpl } = mockFetch([{ body: { url: callback } }]);
      await createCloudClient({ fetch: fetchImpl }).previewHandoff({ ...req, extra: 'x' } as typeof req);
      expect(Object.keys(calls[0].body as object).sort()).toEqual(['h', 'id', 'r']);
    });

    it('401, 404 and 429 are typed refusals the panel can tell apart; anything else is "failed"', async () => {
      const cases: Array<[number | 'network', PreviewHandoffRefusal]> = [
        [401, 'signed-out'],
        [404, 'not-found'],
        [429, 'rate-limited'],
        [400, 'failed'],
        [403, 'failed'],
        [500, 'failed'],
        [502, 'failed'],
        ['network', 'failed'],
      ];
      for (const [status, reason] of cases) {
        const onUnauthorized = vi.fn();
        const fetchImpl: FetchLike =
          status === 'network'
            ? async () => {
                throw new TypeError('Failed to fetch');
              }
            : mockFetch([{ status, body: { error: `HTTP ${status}`, code: status === 429 ? 'cloud-rate-limited' : status === 404 ? 'not-found' : undefined } }]).fetchImpl;
        const e = (await createCloudClient({ fetch: fetchImpl, onUnauthorized })
          .previewHandoff(req)
          .catch((x: unknown) => x)) as PreviewHandoffError;
        expect(e, String(status)).toBeInstanceOf(PreviewHandoffError);
        expect(e, String(status)).toBeInstanceOf(ApiRequestError);
        expect(e.reason, String(status)).toBe(reason);
        expect(e.status, String(status)).toBe(status === 'network' ? 0 : status);
        // a 401 is the gateway's own answer: it ends the cloud session (the dialog says so), like every other route
        expect(onUnauthorized, String(status)).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
      }
    });

    it('a 200 without a string url is a refusal ("failed"), never a frame address', async () => {
      for (const body of [{}, { url: 3 }, { url: null }, [], 'x']) {
        const { fetchImpl } = mockFetch([{ body }]);
        const e = (await createCloudClient({ fetch: fetchImpl })
          .previewHandoff(req)
          .catch((x: unknown) => x)) as PreviewHandoffError;
        expect(e, JSON.stringify(body)).toBeInstanceOf(PreviewHandoffError);
        expect(e.reason).toBe('failed');
      }
      const { fetchImpl } = mockFetch([{ text: '{"url":' }]);
      const bad = (await createCloudClient({ fetch: fetchImpl })
        .previewHandoff(req)
        .catch((x: unknown) => x)) as PreviewHandoffError;
      expect(bad.reason).toBe('failed');
    });
  });

  /** *(Publishing, spec §13.13)* the three user routes and the preview rotation, exactly as `CLOUD_ROUTES` names them. */
  describe('publishing (spec §13.13)', () => {
    const route = (key: keyof typeof CLOUD_ROUTES, params: Record<string, string> = {}) => {
      const [method, template] = CLOUD_ROUTES[key].split(' ');
      return { method, url: template.replace(/<([a-z]+)>/g, (_m, k: string) => encodeURIComponent(params[k])) };
    };
    const op = { id: 'p1', kind: 'publish', state: 'running', startedAt: 'x' };
    const sites = { publish: { domain: 'halugraph.cc', maxSites: 10, maxSiteBytes: 100 * 2 ** 20, maxSiteFiles: 5000, usedBytes: 0, sites: [] } };

    it('publish(slug, {compile, makeDefault}) POSTs the JSON body to publishSite and returns the operation', async () => {
      const { calls, fetchImpl } = mockFetch([{ status: 202, body: { operation: op } }]);
      const res = await createCloudClient({ fetch: fetchImpl }).publish('neon-synth', { compile: '20260928-120000', makeDefault: true });
      expect(calls[0]).toMatchObject({ ...route('publishSite', { slug: 'neon-synth' }), body: { compile: '20260928-120000', makeDefault: true }, credentials: 'same-origin' });
      expect(calls[0].headers['content-type']).toBe('application/json');
      expect(operationOf(res)?.id).toBe('p1');
    });

    it('publish sends only compile and makeDefault (the gateway refuses unknown keys), makeDefault only when given', async () => {
      const { calls, fetchImpl } = mockFetch([{ status: 202, body: { operation: op } }, { status: 202, body: { operation: op } }]);
      const c = createCloudClient({ fetch: fetchImpl });
      await c.publish('a', { compile: '20260928-120000', extra: 1 } as never);
      await c.publish('a', { compile: '20260928-120000', makeDefault: false });
      expect(calls[0].body).toEqual({ compile: '20260928-120000' });
      expect(calls[1].body).toEqual({ compile: '20260928-120000', makeDefault: false });
    });

    it('unpublishSite(projectId) POSTs {} to unpublishSite; setDefaultSite(id | null) POSTs {projectId}', async () => {
      const { calls, fetchImpl } = mockFetch([{ body: sites }, { body: sites }, { body: sites }]);
      const c = createCloudClient({ fetch: fetchImpl });
      await expect(c.unpublishSite('0123456789ab')).resolves.toEqual(sites);
      await c.setDefaultSite('0123456789ab');
      await c.setDefaultSite(null);
      expect(calls[0]).toMatchObject({ ...route('unpublishSite', { id: '0123456789ab' }), body: {} });
      expect(calls[1]).toMatchObject({ ...route('setDefaultSite'), body: { projectId: '0123456789ab' } });
      expect(calls[2]).toMatchObject({ ...route('setDefaultSite'), body: { projectId: null } });
    });

    it('rotatePreview(slug) POSTs {} to rotatePreview', async () => {
      const { calls, fetchImpl } = mockFetch([{ body: { project: {} } }]);
      await createCloudClient({ fetch: fetchImpl }).rotatePreview('neon-synth');
      expect(calls[0]).toMatchObject({ ...route('rotatePreview', { slug: 'neon-synth' }), body: {} });
    });

    it('path parameters are encoded (a hostile slug or id stays one segment)', async () => {
      const { calls, fetchImpl } = mockFetch([{ status: 202, body: { operation: op } }, { body: sites }, { body: {} }]);
      const c = createCloudClient({ fetch: fetchImpl });
      await c.publish('../x', { compile: 'latest' });
      await c.unpublishSite('a/b?c');
      await c.rotatePreview('a b');
      expect(calls.map((x) => x.url)).toEqual(['/_/api/projects/..%2Fx/publish', '/_/api/sites/a%2Fb%3Fc/unpublish', '/_/api/projects/a%20b/preview/rotate']);
    });

    it('a 401 from any of them ends the session (as every gateway route); refusals keep their code and hint', async () => {
      const onUnauthorized = vi.fn();
      const { fetchImpl } = mockFetch([
        { status: 401, body: { error: 'signed out' } },
        { status: 403, body: { error: 'Publishing is not allowed', hint: "Publishing isn't turned on for your account — ask the administrator.", code: 'publish-not-allowed' } },
        { status: 401, body: { error: 'signed out' } },
        { status: 401, body: { error: 'signed out' } },
      ]);
      const c = createCloudClient({ fetch: fetchImpl, onUnauthorized });
      expect(((await c.publish('a', { compile: 'latest' }).catch((x: unknown) => x)) as ApiRequestError).status).toBe(401);
      const refused = (await c.publish('a', { compile: 'latest' }).catch((x: unknown) => x)) as ApiRequestError;
      expect(refused.body).toEqual({ error: 'Publishing is not allowed', hint: "Publishing isn't turned on for your account — ask the administrator.", code: 'publish-not-allowed' });
      await c.unpublishSite('0123456789ab').catch(() => {});
      await c.setDefaultSite(null).catch(() => {});
      expect(onUnauthorized).toHaveBeenCalledTimes(3);
    });
  });

  /** *(M7, zip; spec §13.15 Download .zip)* the check and the mint; the download itself is a navigation, never fetched. */
  describe('Download .zip (spec §13.15)', () => {
    const check = { file: 'my-synth-20261002-1200.zip', tree: { entries: 3, bytes: 10 }, history: null, historyProblem: 'no-git', limits: { entries: 200_000, bytes: 2_000_000_000 } };

    it('downloadCheck(slug) POSTs {} to downloadCheck; download(slug, {history}) POSTs only {history} to download', async () => {
      const { calls, fetchImpl } = mockFetch([{ body: check }, { body: { url: '/_/api/downloads/abc', file: 'x.zip' } }, { body: { url: '/_/api/downloads/def', file: 'y.zip' } }]);
      const c = createCloudClient({ fetch: fetchImpl });
      await expect(c.downloadCheck('my-synth')).resolves.toEqual(check);
      await expect(c.download('my-synth', { history: true, extra: 1 } as never)).resolves.toEqual({ url: '/_/api/downloads/abc', file: 'x.zip' });
      await c.download('a b', { history: false });
      expect(calls[0]).toMatchObject({ url: '/_/api/projects/my-synth/download/check', method: 'POST', body: {}, credentials: 'same-origin' });
      expect(calls[1]).toMatchObject({ url: '/_/api/projects/my-synth/download', method: 'POST', body: { history: true } });
      expect(calls[2]).toMatchObject({ url: '/_/api/projects/a%20b/download', body: { history: false } });
      for (const call of calls) expect(call.headers['content-type']).toBe('application/json');
      expect(CLOUD_ROUTES.downloadCheck).toBe('POST /_/api/projects/<slug>/download/check');
      expect(CLOUD_ROUTES.download).toBe('POST /_/api/projects/<slug>/download');
    });

    it('a refusal keeps the gateway’s words, code and hint; a 401 ends the session', async () => {
      const onUnauthorized = vi.fn();
      const { fetchImpl } = mockFetch([
        { status: 409, body: { error: 'another download is still running', code: 'busy' } },
        { status: 401, body: { error: 'signed out' } },
      ]);
      const c = createCloudClient({ fetch: fetchImpl, onUnauthorized });
      const busy = (await c.download('a', { history: true }).catch((x: unknown) => x)) as ApiRequestError;
      expect(busy).toBeInstanceOf(ApiRequestError);
      expect([busy.status, busy.message, busy.code]).toEqual([409, 'another download is still running', 'busy']);
      await c.downloadCheck('a').catch(() => {});
      expect(onUnauthorized).toHaveBeenCalledTimes(1);
    });
  });

  it('operationOf accepts {operation} or the operation itself, and refuses anything else', () => {
    const op = { id: 'x', kind: 'restart', state: 'running', startedAt: 't' };
    expect(operationOf({ operation: op })).toEqual(op);
    expect(operationOf(op)).toEqual(op);
    for (const bad of [null, {}, { operation: {} }, { id: 1, state: 'done' }, { id: 'x', state: 'weird' }, 'x']) expect(operationOf(bad)).toBeNull();
  });
});
