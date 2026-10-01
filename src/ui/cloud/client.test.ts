import { ApiRequestError, type FetchLike } from '../api/client';
import { makeCloudMe } from '../test/fixtures';
import { createCloudClient, operationOf } from './client';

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

  it('operationOf accepts {operation} or the operation itself, and refuses anything else', () => {
    const op = { id: 'x', kind: 'restart', state: 'running', startedAt: 't' };
    expect(operationOf({ operation: op })).toEqual(op);
    expect(operationOf(op)).toEqual(op);
    for (const bad of [null, {}, { operation: {} }, { id: 1, state: 'done' }, { id: 'x', state: 'weird' }, 'x']) expect(operationOf(bad)).toBeNull();
  });
});
