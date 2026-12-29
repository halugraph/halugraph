/**
 * The official MCP client as the assistant (spec §13.11): it finds the sign-in server by itself, registers, signs in, refreshes and lists
 * the tools, in both generations of the protocol. Its own checks (issuer, resource, schemas) are the point: nothing of ours reads the
 * answers here.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport, UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/client';
import { CLAUDE, startAssistantsKit, type AssistantsKit } from './testAssistants';

// cloud mode is Linux-only (spec §13)
describe.skipIf(process.platform !== 'linux')('assistants: the official client', () => {
  let k: AssistantsKit;
  beforeAll(async () => {
    k = await startAssistantsKit();
  }, 60_000);
  afterAll(() => k?.close());

  /** `fetch` that finds the test site: its name is not in every resolver. */
  const seen: string[] = [];
  const versions: string[] = [];
  const localFetch = async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const u = new URL(url);
    expect(u.host).toBe(k.h.host);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const r = await k.h.request({ method: init?.method ?? 'GET', path: u.pathname + u.search, headers, ...(init?.body === undefined || init.body === null ? {} : { body: String(init.body) }) });
    seen.push(`${init?.method ?? 'GET'} ${u.pathname} ${r.status}`);
    versions.push(headers['mcp-protocol-version'] ?? '');
    const out = new Headers();
    for (const [n, v] of Object.entries(r.headers)) if (typeof v === 'string') out.set(n, v);
    return new Response([202, 204].includes(r.status) ? null : new Uint8Array(r.body), { status: r.status, headers: out });
  };

  function provider() {
    const kept: Record<string, any> = {};
    const p: OAuthClientProvider = {
      redirectUrl: CLAUDE,
      clientMetadata: { client_name: 'x', redirect_uris: [CLAUDE], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] },
      state: () => 'client-state',
      clientInformation: () => kept.client,
      saveClientInformation: (c) => void (kept.client = c),
      tokens: () => kept.tokens,
      saveTokens: (t) => void (kept.tokens = t),
      redirectToAuthorization: (u) => void (kept.url = u),
      saveCodeVerifier: (v) => void (kept.verifier = v),
      codeVerifier: () => kept.verifier,
      saveDiscoveryState: (s) => void (kept.discovery = s),
      discoveryState: () => kept.discovery,
    };
    return { p, kept };
  }

  it.each(['legacy', 'auto'] as const)('signs in and lists the projects (%s)', async (mode) => {
    const bob = await k.h.signIn('bob');
    await k.projects('bob', ['garden']);
    const { p, kept } = provider();
    const transport = () => new StreamableHTTPClientTransport(new URL(k.address), { authProvider: p, fetch: localFetch });
    const client = () => new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode } });
    const first = transport();
    await expect(client().connect(first)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(kept.client.client_id).toBe('claude');
    expect(new URL(kept.url).searchParams.get('resource')).toBe(k.address);

    const r = await k.authorize(new URL(kept.url).search.slice(1), { cookie: bob.cookie });
    const id = new URL(r.headers.location!, k.h.url).searchParams.get('request');
    expect(id).not.toBeNull();
    const approved = await k.h.request({ method: 'POST', path: `/_/api/assistants/requests/${id}/approve`, cookie: `${bob.cookie}; ${r.headers['set-cookie']![0].split(';')[0]}`, headers: { origin: k.h.url, 'content-type': 'application/json' }, body: '{"scopes":["projects:read"]}' });
    await first.finishAuth(new URL(approved.json().redirect).searchParams);

    const c = client();
    await c.connect(transport());
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name)).toEqual(['ws_projects', 'ws_status', 'ws_read']);
    const answer = await c.callTool({ name: 'ws_projects', arguments: {} });
    expect((answer.content as { text: string }[])[0].text).toBe('You have 1 project: garden. Your workspace is asleep.');
    // wrong arguments are an answer the model can read, not an exception
    expect((await c.callTool({ name: 'ws_projects', arguments: { search: 5 } })).isError).toBe(true);
    await c.close();
    expect(versions.at(-1)).toBe(mode === 'auto' ? '2026-07-28' : '2025-11-25');
    // the token runs out: the client refreshes by itself
    k.advance(3_600_000);
    const before = kept.tokens.access_token;
    const later = client();
    await later.connect(transport());
    expect((await later.listTools()).tools).toHaveLength(3);
    expect(kept.tokens.access_token).not.toBe(before);
    await later.close();
    expect(seen).toContain('POST /_/oauth/register 201');
  });
});
