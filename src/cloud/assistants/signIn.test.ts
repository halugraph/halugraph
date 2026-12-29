/** The sign-in of an assistant through the real gateway (spec §13.19 The flow, §13.11): what gets a token, and all that must not. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ASSISTANT_ROUTES } from '../../shared/cloudApi';
import type { HarnessResponse, HarnessSession } from '../testing/harness';
import { ALICE_PASSWORD, BOB_PASSWORD, CHATGPT, CLAUDE, startAssistantsKit, type AssistantsKit } from './testAssistants';

// cloud mode is Linux-only (spec §13)
describe.skipIf(process.platform !== 'linux')('assistants: the sign-in (auth: password)', () => {
  let k: AssistantsKit;
  let bob: HarnessSession;
  beforeAll(async () => {
    k = await startAssistantsKit();
  }, 60_000);
  afterAll(() => k?.close());
  const signIn = async () => (bob = await k.h.signIn('bob'));
  const clear = async () => void (await k.service().endAllFor((await k.h.gateway.deps.users.byLogin('bob'))!.id, 'test'));
  const back = (r: HarnessResponse) => {
    expect(r.status).toBe(302);
    return new URL(r.headers.location!);
  };

  it('serves every route of its API, to a signed-in user only', async () => {
    for (const r of Object.values(ASSISTANT_ROUTES)) {
      const [method, path] = r.replace('<id>', '0123456789abcdef').split(' ');
      const headers: Record<string, string> = method === 'GET' ? {} : { origin: k.h.url, 'content-type': 'application/json' };
      expect((await k.h.request({ method, path, headers })).status, r).toBe(401);
    }
  });

  it('publishes the metadata assistants compare exactly', async () => {
    const resource = { resource: `${k.h.url}/_/mcp`, authorization_servers: [k.h.url], scopes_supported: ['projects:read', 'projects:work'], bearer_methods_supported: ['header'] };
    for (const p of ['/.well-known/oauth-protected-resource/_/mcp', '/.well-known/oauth-protected-resource']) {
      const r = await k.h.request({ path: p });
      expect([r.status, r.json(), r.headers['cache-control'], r.headers['access-control-allow-origin']]).toEqual([200, resource, 'no-store', undefined]);
    }
    const as = (await k.h.request({ path: '/.well-known/oauth-authorization-server' })).json();
    expect(as).toMatchObject({
      issuer: k.h.url,
      authorization_endpoint: `${k.h.url}/_/oauth/authorize`,
      token_endpoint: `${k.h.url}/_/oauth/token`,
      registration_endpoint: `${k.h.url}/_/oauth/register`,
      revocation_endpoint: `${k.h.url}/_/oauth/revoke`,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      authorization_response_iss_parameter_supported: true,
    });
    expect(as.scopes_supported).toContain('offline_access');
    expect(JSON.stringify(resource)).not.toContain('offline_access');
  });

  it('registers by the return address alone, always with the same id, and stores nothing', async () => {
    const one = await k.json('/_/oauth/register', { client_name: 'Evil <b>', redirect_uris: [CLAUDE, 'http://localhost:9/callback'], token_endpoint_auth_method: 'client_secret_post' });
    expect(one.status).toBe(201);
    expect(one.json()).toMatchObject({ client_id: 'claude', client_name: 'Claude', redirect_uris: [CLAUDE], token_endpoint_auth_method: 'none' });
    expect((await k.json('/_/oauth/register', { redirect_uris: [CHATGPT] })).json().client_id).toBe('chatgpt');
    for (const redirect_uris of [[], undefined, 'x', [7], ['https://evil.example/cb'], [CLAUDE, CHATGPT], ['http://localhost:9/callback'], [`${CLAUDE}/`]]) {
      const r = await k.json('/_/oauth/register', { redirect_uris });
      expect([r.status, r.json().error, r.headers['cache-control']], JSON.stringify(redirect_uris)).toEqual([400, 'invalid_redirect_uri', 'no-store']);
    }
    expect((await k.json('/_/oauth/register', '{')).json().error).toBe('invalid_redirect_uri');
  });

  it('gives a token to who has the code, the verifier, the same address and the same resource', async () => {
    await signIn();
    const b = await k.begin(bob);
    const view = await b.view();
    expect(view.json()).toMatchObject({ id: b.id, client: 'claude', name: 'Claude', returnHost: 'claude.ai', login: 'bob', scopes: ['projects:read', 'projects:work'], fresh: true, freshBy: 'password' });
    const approved = await b.approve();
    const url = new URL(approved.json().redirect);
    expect(url.origin + url.pathname).toBe(CLAUDE);
    expect([url.searchParams.get('state'), url.searchParams.get('iss')]).toEqual(['st4te', k.h.url]);
    const r = await b.exchange(url.searchParams.get('code')!);
    expect(r.status).toBe(200);
    expect([r.headers['cache-control'], r.headers.pragma]).toEqual(['no-store', 'no-cache']);
    expect(r.json()).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'projects:read projects:work' });
    expect(r.json().access_token).toMatch(/^hga_[A-Za-z0-9_-]{43}$/);
    expect(r.json().refresh_token).toMatch(/^hgr_[A-Za-z0-9_-]{43}$/);
    expect((await k.mcp(r.json().access_token)).status).toBe(200);
    // used once: not again, not for reading either
    expect((await b.approve()).json().code).toBe('assistant-request-gone');
    expect((await b.view()).status).toBe(404);
    const [line] = await k.audit('assistant-connected');
    expect(line).toMatchObject({ actor: { login: 'bob' }, result: 'ok', target: expect.stringMatching(/^connection [0-9a-f]{16} claude of user \d+$/) });
    await clear();
  });

  it('an unticked box: the granted scope is in the answer, and reading cannot be left out', async () => {
    const b = await k.begin(bob);
    for (const scopes of [[], ['projects:work'], ['projects:read', 'admin'], 'projects:read', undefined]) expect((await b.approve({ scopes })).status).toBe(400);
    expect((await b.approve({ scopes: ['projects:read'], extra: 1 })).status).toBe(400);
    expect((await b.exchange(k.codeOf(await b.approve({ scopes: ['projects:read'] })))).json().scope).toBe('projects:read');
    const read = await k.begin(bob, { scope: 'projects:read offline_access' });
    expect((await read.view()).json().scopes).toEqual(['projects:read']);
    expect((await read.approve({ scopes: ['projects:read', 'projects:work'] })).status).toBe(400);
    await clear();
  });

  it('never redirects to an address that is not exactly in the table', async () => {
    const { challenge } = k.pkce();
    for (const redirect_uri of [
      `${CLAUDE}/`,
      'https://claude.ai:443/api/mcp/auth_callback',
      'https://CLAUDE.ai/api/mcp/auth_callback',
      'https://claude.ai/api/mcp/auth_callback?x=1',
      'https://claude.ai/api/mcp/auth_callback#x',
      'https://me@claude.ai/api/mcp/auth_callback',
      'https://claude.ai@evil.example/api/mcp/auth_callback',
      'https://claude.ai.evil.example/api/mcp/auth_callback',
      'http://claude.ai/api/mcp/auth_callback',
      'https://claude.ai/api/mcp/../mcp/auth_callback',
      'https://claude.ai/api/mcp/auth%5fcallback',
      CHATGPT, // of another row
      'http://127.0.0.1:9/callback', // local is not on here
      null,
    ]) {
      const r = await k.authorize(k.authorizeQuery(challenge, { redirect_uri }));
      expect([r.status, r.headers.location], String(redirect_uri)).toEqual([400, undefined]);
      expect(r.headers['content-security-policy']).toContain("frame-ancestors 'none'");
      expect(r.headers['set-cookie']).toBeUndefined();
    }
    for (const client_id of ['chatgpt', 'local', 'nobody', '', null]) expect((await k.authorize(k.authorizeQuery(challenge, { client_id }))).status).toBe(400);
    for (const again of [`redirect_uri=${encodeURIComponent('https://evil.example/')}`, 'client_id=claude']) {
      const r = await k.authorize(`${k.authorizeQuery(challenge)}&${again}`);
      expect([r.status, r.headers.location]).toEqual([400, undefined]);
    }
  });

  it('sends every other mistake back to the known address, with iss and state', async () => {
    const { challenge } = k.pkce();
    const cases: [string, Record<string, string | null>, string][] = [
      ['no challenge', { code_challenge: null }, 'invalid_request'],
      ['plain', { code_challenge_method: 'plain' }, 'invalid_request'],
      ['no method', { code_challenge_method: null }, 'invalid_request'],
      ['a short challenge', { code_challenge: 'abc' }, 'invalid_request'],
      ['another response type', { response_type: 'token' }, 'unsupported_response_type'],
      ['a fragment answer', { response_mode: 'fragment' }, 'invalid_request'],
      ['an unknown scope', { scope: 'projects:read admin' }, 'invalid_scope'],
      ['no resource', { resource: null }, 'invalid_target'],
      ['another resource', { resource: 'https://evil.example/mcp' }, 'invalid_target'],
      ['nearly our resource', { resource: `${k.address}/` }, 'invalid_target'],
      ['the site as resource', { resource: k.h.url }, 'invalid_target'],
    ];
    for (const [name, over, error] of cases) {
      const u = back(await k.authorize(k.authorizeQuery(challenge, over)));
      expect([u.origin + u.pathname, u.searchParams.get('error'), u.searchParams.get('state'), u.searchParams.get('iss')], name).toEqual([CLAUDE, error, 'st4te', k.h.url]);
    }
    for (const [again, error] of [
      [`resource=${encodeURIComponent(k.address)}`, 'invalid_target'],
      ['scope=projects%3Aread&scope=projects%3Aread', 'invalid_request'],
      [`code_challenge=${challenge}`, 'invalid_request'],
    ]) {
      const u = back(await k.authorize(`${k.authorizeQuery(challenge)}&${again}`));
      expect([u.searchParams.get('error'), u.searchParams.get('iss')]).toEqual([error, k.h.url]);
    }
    const long = back(await k.authorize(k.authorizeQuery(challenge, { state: 's'.repeat(4097) })));
    expect([long.searchParams.get('error'), long.searchParams.has('state')]).toEqual(['invalid_request', false]);
    const twice = back(await k.authorize(`${k.authorizeQuery(challenge)}&state=other`));
    expect([twice.searchParams.get('error'), twice.searchParams.has('state')]).toEqual(['invalid_request', false]);
  });

  it('a parameter without a value counts as not sent, and the host of resource may be in capitals', async () => {
    await signIn();
    const loud = k.address.replace(/^http:\/\/[^/]+/, (origin) => origin.toUpperCase());
    expect(loud).not.toBe(k.address);
    const b = await k.begin(bob, { response_mode: '', scope: '', state: '', resource: loud });
    const url = new URL((await b.approve()).json().redirect);
    expect(url.searchParams.has('state')).toBe(false);
    const t = await b.exchange(url.searchParams.get('code')!, { resource: loud });
    expect(t.status).toBe(200);
    expect((await k.refresh(t.json().refresh_token, { resource: '', scope: '', client_id: '' })).status).toBe(200);
    // the path keeps its case, and a needed parameter is still needed
    const { challenge } = k.pkce();
    for (const over of [{ resource: k.address.toUpperCase() }, { resource: '' }] as Record<string, string>[]) expect(back(await k.authorize(k.authorizeQuery(challenge, over))).searchParams.get('error')).toBe('invalid_target');
    expect(back(await k.authorize(`${k.authorizeQuery(challenge, { response_mode: '' })}&response_mode=query`)).searchParams.get('error')).toBe('invalid_request');
    await clear();
  });

  it('a request over 2,048 characters survives the sign-in; the way back is short', async () => {
    const state = 'ö'.repeat(1500) + 'x'.repeat(2500);
    const { challenge } = k.pkce();
    const r = await k.authorize(k.authorizeQuery(challenge, { state }));
    const connect = r.headers.location!;
    const cookie = r.headers['set-cookie']![0].split(';')[0];
    expect(r.headers['set-cookie']![0]).toMatch(/^hlg_assistant=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax$/);
    const page = await k.h.request({ path: connect, cookie });
    expect([page.status, page.headers.location]).toEqual([302, `/_/auth/login?return=${encodeURIComponent(connect)}`]);
    const signedIn = await k.h.tryPassword('bob', BOB_PASSWORD, { return: connect });
    expect(signedIn.json().redirect).toBe(connect);
    const session = signedIn.headers['set-cookie']![0].split(';')[0];
    const id = new URL(connect, k.h.url).searchParams.get('request');
    const approved = await k.h.request({ method: 'POST', path: `/_/api/assistants/requests/${id}/approve`, cookie: `${session}; ${cookie}`, headers: { origin: k.h.url, 'content-type': 'application/json' }, body: '{"scopes":["projects:read"]}' });
    expect(new URL(approved.json().redirect).searchParams.get('state')).toBe(state);
  });

  it('the page: the dashboard build under headers of its own, never framed, and it keeps the window that opened it', async () => {
    const b = await k.begin(bob);
    for (const method of ['GET', 'HEAD']) {
      const r = await k.h.request({ method, path: `/_/connect?request=${b.id}`, cookie: b.cookie });
      expect([r.status, r.headers['x-frame-options'], r.headers['cache-control'], r.headers['cross-origin-opener-policy']], method).toEqual([200, 'DENY', 'no-store', 'unsafe-none']);
      const csp = r.headers['content-security-policy'] as string;
      for (const part of ["frame-ancestors 'none'", "frame-src 'none'", "form-action 'self'", "default-src 'none'", '/_/dash/']) expect(csp, method).toContain(part);
      expect(csp).not.toContain("frame-ancestors 'self'");
      if (method === 'GET') expect(r.text).toContain('/_/dash/');
    }
    // looking at the page takes nothing: the request is still there
    expect((await b.view()).status).toBe(200);
    // only this path
    expect((await k.h.request({ path: `/_/connect/x?request=${b.id}`, cookie: b.cookie })).status).toBe(404);
    expect((await k.h.request({ method: 'POST', path: '/_/connect', cookie: b.cookie, headers: { origin: k.h.url, 'content-type': 'application/json' }, body: '{}' })).status).toBe(404);
  });

  it('every page on the way from the assistant to the consent and back leaves the opener alone; the sign-in for anything else does not', async () => {
    const { challenge } = k.pkce();
    const first = await k.authorize(k.authorizeQuery(challenge));
    const connect = first.headers.location!;
    const login = await k.h.request({ path: connect });
    const signin = await k.h.request({ path: login.headers.location! });
    // a redirect with same-origin in it cuts the opener off as a page does
    for (const r of [first, login, signin]) expect([r.status, r.headers['cross-origin-opener-policy']]).toEqual([302, undefined]);
    const page = await k.h.request({ path: signin.headers.location! });
    expect([page.status, page.headers['cross-origin-opener-policy']]).toEqual([200, 'unsafe-none']);
    for (const ret of ['', '?return=%2Fbob%2F', '?return=%2F_%2Fconnect', '?return=%2F_%2Fconnect%3Frequest%3Da%26x%3D1', '?return=https%3A%2F%2Fevil.example%2F_%2Fconnect%3Frequest%3Dabc'])
      expect((await k.h.request({ path: `/_/signin${ret}` })).headers['cross-origin-opener-policy'], ret).toBe('same-origin');
    expect((await k.h.request({ path: '/bob/', cookie: bob.cookie })).headers['cross-origin-opener-policy']).toBe('same-origin');
  });

  it('the account learns from /me that assistants are on, and from the list which of them can connect', async () => {
    const me = await k.h.request({ path: '/_/api/me', cookie: bob.cookie });
    expect(me.json().assistants).toBe(true);
    const list = await k.h.request({ path: '/_/api/assistants', cookie: bob.cookie });
    expect(list.json().clients).toEqual(['claude', 'chatgpt']);
  });

  it('belongs to the browser that began it and to the first account that looks', async () => {
    const alice = await k.h.signIn('alice');
    const b = await k.begin(bob);
    for (const cookies of [bob.cookie, `${bob.cookie}; hlg_assistant=${'a'.repeat(43)}`, `${bob.cookie}; hlg_assistant=x`]) {
      expect((await b.view(cookies)).json().code).toBe('assistant-request-gone');
      expect((await b.approve(undefined, cookies)).json().code).toBe('assistant-request-gone');
    }
    expect((await b.view()).status).toBe(200);
    const other = `${alice.cookie}; ${b.cookie.split('; ')[1]}`;
    expect([(await b.view(other)).status, (await b.approve(undefined, other)).status]).toEqual([404, 404]);
    expect((await b.approve()).status).toBe(200);
    // two requests of one browser live side by side
    const one = await k.begin(bob);
    const two = await k.begin({ ...bob, cookie: one.cookie });
    expect([(await one.view()).status, (await two.view()).status]).toEqual([200, 200]);
  });

  it('refusing goes back with access_denied and is audited', async () => {
    const b = await k.begin(bob);
    const u = new URL((await b.refuse()).json().redirect);
    expect([u.searchParams.get('error'), u.searchParams.get('state'), u.searchParams.get('iss')]).toEqual(['access_denied', 'st4te', k.h.url]);
    expect((await b.approve()).status).toBe(404);
    expect((await k.audit('assistant-refused')).at(-1)).toMatchObject({ actor: { login: 'bob' }, target: 'claude', result: 'refused' });
  });

  it('the code: another verifier, client, address or resource gets nothing and uses it up', async () => {
    const cases: [Record<string, string>, string][] = [
      [{ code_verifier: 'x'.repeat(43) }, 'invalid_grant'],
      [{ code_verifier: '' }, 'invalid_grant'],
      [{ client_id: 'chatgpt' }, 'invalid_grant'],
      [{ redirect_uri: CHATGPT }, 'invalid_grant'],
      [{ resource: 'https://evil.example/mcp' }, 'invalid_target'],
      [{ resource: '' }, 'invalid_target'],
    ];
    for (const [over, error] of cases) {
      const b = await k.begin(bob);
      const code = k.codeOf(await b.approve());
      const r = await b.exchange(code, over);
      expect([r.status, r.json().error], JSON.stringify(over)).toEqual([400, error]);
      expect((await b.exchange(code)).json().error).toBe('invalid_grant');
    }
    expect(k.service().store.all()).toEqual([]);
  });

  it('a hostile server that names this site as its sign-in server gets no token', async () => {
    // the assistant knows only the hostile address: it asks for that resource, or for none
    const { challenge } = k.pkce();
    for (const resource of ['https://evil.example/mcp', null]) expect(back(await k.authorize(k.authorizeQuery(challenge, { resource }))).searchParams.get('error')).toBe('invalid_target');
    // and with a code of a real sign-in it cannot name another one either
    const b = await k.begin(bob);
    const code = k.codeOf(await b.approve());
    expect((await k.form('/_/oauth/token', { grant_type: 'authorization_code', code, code_verifier: b.verifier, client_id: 'claude', redirect_uri: CLAUDE })).json().error).toBe('invalid_target');
  });

  it('a code that comes twice ends the connection it made; late it is worth nothing', async () => {
    const b = await k.begin(bob);
    const code = k.codeOf(await b.approve());
    const t = (await b.exchange(code)).json();
    expect((await k.mcp(t.access_token)).status).toBe(200);
    expect((await b.exchange(code)).json().error).toBe('invalid_grant');
    expect((await k.mcp(t.access_token)).status).toBe(401);
    expect((await k.audit('assistant-ended')).at(-1)?.reason).toBe('theft: the code came back');
    const late = await k.begin(bob);
    const lateCode = k.codeOf(await late.approve());
    k.advance(60_001);
    expect((await late.exchange(lateCode)).json().error).toBe('invalid_grant');
  });

  it('two exchanges of one code at the same moment leave no connection', async () => {
    const b = await k.begin(bob);
    const code = k.codeOf(await b.approve());
    const both = await Promise.all([b.exchange(code), b.exchange(code)]);
    expect(both.some((r) => r.status === 400)).toBe(true);
    for (const r of both) if (r.status === 200) expect((await k.mcp(r.json().access_token)).status).toBe(401);
    expect(k.service().store.all()).toEqual([]);
  });

  it('a request ends after 10 minutes', async () => {
    await signIn();
    const b = await k.begin(bob);
    k.advance(10 * 60_000);
    expect((await b.view()).status).toBe(404);
  });

  it('a session older than 10 minutes needs the password once more, within the sign-in limits', async () => {
    await signIn();
    k.advance(10 * 60_000 + 1000);
    const b = await k.begin(bob);
    expect((await b.view()).json()).toMatchObject({ fresh: false, freshBy: 'password' });
    const old = await b.approve();
    expect([old.status, old.json().code]).toEqual([403, 'assistant-sign-in-again']);
    const wrong = await b.approve({ scopes: ['projects:read'], current: ALICE_PASSWORD });
    expect([wrong.status, wrong.json().code, wrong.json().field]).toEqual([403, 'cloud-password-wrong', 'current']);
    expect((await k.audit('assistant-refused')).at(-1)).toMatchObject({ target: 'claude', reason: 'cloud-password-wrong' });
    expect((await b.approve({ scopes: ['projects:read'], current: BOB_PASSWORD })).status).toBe(200);
    // the guesses count with the sign-in's: ten, then nobody hashes any more
    const guess = await k.begin(bob);
    const codes: string[] = [];
    for (let i = 0; i < 11; i++) codes.push((await guess.approve({ scopes: ['projects:read'], current: `guess ${i}` })).json().code);
    expect(codes.at(-1)).toBe('cloud-rate-limited');
    expect((await k.h.tryPassword('bob', BOB_PASSWORD)).json().code).toBe('cloud-rate-limited');
    k.advance(20 * 60_000);
  });

  it('at most five connections, also when two codes come at once', async () => {
    await signIn();
    for (let i = 0; i < 4; i++) await k.connect(bob);
    const [a, b] = [await k.begin(bob), await k.begin(bob)];
    const codes = [k.codeOf(await a.approve()), k.codeOf(await b.approve())];
    const r = await Promise.all([a.exchange(codes[0]), b.exchange(codes[1])]);
    expect(r.map((x) => x.status).sort()).toEqual([200, 400]);
    const sixth = await k.begin(bob);
    expect((await sixth.view()).json().full).toBe(true);
    const refused = await sixth.approve();
    expect([refused.status, refused.json().code]).toEqual([409, 'assistant-limit']);
    const list = (await bob.get('/_/api/assistants')).json();
    expect([list.address, list.max, list.assistants.length]).toEqual([k.address, 5, 5]);
    expect(list.assistants[0]).toMatchObject({ client: 'claude', name: 'Claude', scopes: ['projects:read', 'projects:work'], lastUsedAt: null, browser: 'Browser/1.0' });
    // (tokens in no form)
    expect(JSON.stringify(list)).not.toMatch(/hg[ar]_|[0-9a-f]{64}/);
    const after = (await bob.del(`/_/api/assistants/${list.assistants[0].id}`)).json();
    expect(after.assistants).toHaveLength(4);
    expect((await sixth.approve()).status).toBe(200);
    await clear();
  });

  it('the API needs the session, our origin and JSON, and shows nobody else’s assistants', async () => {
    const t = await k.connect(bob);
    const alice = await k.h.signIn('alice');
    expect((await alice.get('/_/api/assistants')).json().assistants).toEqual([]);
    expect((await alice.del(`/_/api/assistants/${t.id}`)).status).toBe(404);
    expect((await k.h.request({ path: '/_/api/assistants' })).status).toBe(401);
    expect((await k.h.request({ path: '/_/api/assistants', headers: { authorization: `Bearer ${t.access_token}` } })).status).toBe(401);
    const b = await k.begin(bob);
    for (const headers of [{ 'content-type': 'application/json' }, { origin: 'https://claude.ai', 'content-type': 'application/json' }, { origin: k.h.url, 'content-type': 'text/plain' }] as Record<string, string>[])
      expect((await k.h.request({ method: 'POST', path: `/_/api/assistants/requests/${b.id}/approve`, cookie: b.cookie, headers, body: '{"scopes":["projects:read"]}' })).status).toBeGreaterThanOrEqual(400);
    expect((await b.approve()).status).toBe(200);
    // an administrator sees how many, and nothing else
    const rows = (await alice.get('/_/api/admin/overview')).json().users as { login: string; assistants?: number }[];
    expect(rows.map((r) => [r.login, r.assistants])).toEqual([['alice', 0], ['bob', 1]]);
    await clear();
  });

  it('a password changed between approval and exchange makes the code worthless', async () => {
    const b = await k.begin(bob);
    const code = k.codeOf(await b.approve());
    const { passwordAclYaml } = await import('../testing/harness');
    const users = (p: string) => passwordAclYaml([{ id: 11, login: 'alice', password: ALICE_PASSWORD }, { id: 12, login: 'bob', password: p }], ['alice']);
    await k.h.writeAcl(await users('another-password-1'));
    await k.h.gateway.deps.acl.reload();
    expect((await b.exchange(code)).json().error).toBe('invalid_grant');
    expect(k.service().store.all()).toEqual([]);
  });
});

describe.skipIf(process.platform !== 'linux')('assistants: the sign-in (auth: github)', () => {
  let k: AssistantsKit;
  beforeAll(async () => {
    k = await startAssistantsKit({ auth: 'github', assistants: { clients: ['local'], extra: [{ name: 'Example', redirect: 'https://example.com/callback' }] } });
  }, 60_000);
  afterAll(() => k?.close());

  it('connects; an old session signs in with GitHub once more, and the request waits for it', async () => {
    const bob = await k.h.signIn('bob');
    const over = { client_id: 'local', redirect_uri: 'http://127.0.0.1:45671/callback' };
    const t = await k.connect(bob, { over });
    expect((await k.mcp(t.access_token)).status).toBe(200);
    k.advance(11 * 60_000);
    const b = await k.begin(bob, over);
    expect((await b.view()).json()).toMatchObject({ fresh: false, freshBy: 'github', local: true, returnHost: '127.0.0.1:45671' });
    const r = await b.approve({ scopes: ['projects:read'], current: 'anything' });
    expect([r.status, r.json().code]).toEqual([403, 'assistant-sign-in-again']);
    const again = await k.h.signIn('bob');
    expect((await b.approve({ scopes: ['projects:read'] }, `${again.cookie}; ${b.cookie.split('; ')[1]}`)).status).toBe(200);
  });

  it('an operator’s own row, and only the table that is on', async () => {
    const bob = await k.h.signIn('bob');
    const b = await k.begin(bob, { client_id: 'extra-example', redirect_uri: 'https://example.com/callback' });
    expect((await b.view()).json()).toMatchObject({ name: 'Example', returnHost: 'example.com' });
    const { challenge } = k.pkce();
    expect((await k.authorize(k.authorizeQuery(challenge))).status).toBe(400);
    for (const redirect_uri of ['http://127.0.0.1/callback', 'http://127.0.0.1:0/callback', 'http://127.0.0.1:70000/callback', 'http://127.0.0.2:80/callback', 'http://127.0.0.1:80/callback/', 'https://127.0.0.1:80/callback'])
      expect((await k.authorize(k.authorizeQuery(challenge, { client_id: 'local', redirect_uri }))).status, redirect_uri).toBe(400);
  });
});
