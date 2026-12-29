import type { IncomingHttpHeaders } from 'node:http';
import { VIA_HEADER } from '../../shared/assistants';
import { ASSET_CSP_PASSIVE, ASSET_CSP_SANDBOX } from './csp';
import {
  checkPublicRequest,
  classifyProjectPath,
  forwardRequestHeaders,
  isOwnPreviewOrigin,
  filterResponseHeaders,
  isScriptingType,
  isZipUploadPath,
  loggedPath,
  proxiedResponse,
  previewResponseHeaders,
  proxyPathProblem,
  refusedFetchDest,
  type RequestFacts,
} from './policy';

const ORIGIN = 'https://halugraph.com';

describe('forwardRequestHeaders (spec §13.6 request allowlist)', () => {
  const all: IncomingHttpHeaders = {
    'content-type': 'application/json',
    'content-length': '12',
    accept: '*/*',
    'accept-language': 'el',
    range: 'bytes=0-1',
    'if-none-match': '"x"',
    'if-modified-since': 'Tue',
    origin: ORIGIN,
    'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'cors',
    'sec-fetch-dest': 'empty',
    'x-halugraph-terminal-token': 't',
    cookie: '__Host-halugraph=secret',
    authorization: 'Bearer x',
    'cf-connecting-ip': '1.2.3.4',
    'cf-ipcountry': 'GR',
    forwarded: 'for=1.2.3.4',
    'x-forwarded-for': '1.2.3.4',
    'x-forwarded-host': 'evil',
    'x-halugraph-client-ip': '1.2.3.4',
    'x-halugraph-client': 'cli',
    'x-halugraph-workspace-key': 'forged',
    host: 'halugraph.com',
    connection: 'upgrade',
    upgrade: 'websocket',
    'sec-websocket-key': 'k',
    'sec-websocket-version': '13',
    'sec-websocket-protocol': 'p',
    'sec-websocket-extensions': 'permessage-deflate',
    'transfer-encoding': 'chunked',
    'accept-encoding': 'gzip',
    'user-agent': 'UA',
    referer: 'https://halugraph.com/x/',
  };
  it('keeps only the allowlist; drops cookies, credentials, Cloudflare and forwarding headers', () => {
    expect(forwardRequestHeaders(all, { upgrade: false })).toEqual({
      'content-type': 'application/json',
      'content-length': '12',
      accept: '*/*',
      'accept-language': 'el',
      range: 'bytes=0-1',
      'if-none-match': '"x"',
      'if-modified-since': 'Tue',
      origin: ORIGIN,
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
      'x-halugraph-terminal-token': 't',
    });
  });
  it('upgrades also keep Connection, Upgrade and Sec-WebSocket-Key / Version / Protocol (not Extensions)', () => {
    const h = forwardRequestHeaders(all, { upgrade: true });
    expect(h).toMatchObject({ connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'k', 'sec-websocket-version': '13', 'sec-websocket-protocol': 'p' });
    expect(h['sec-websocket-extensions']).toBeUndefined();
    expect(h.cookie).toBeUndefined();
  });
  it("(assistants, spec §13.19) a page cannot say that an assistant speaks: the header is the gateway's own", () => {
    for (const o of [{ upgrade: false }, { upgrade: true }, { upgrade: false, preview: true }]) {
      expect(Object.keys(forwardRequestHeaders({ ...all, [VIA_HEADER]: 'Claude' }, o))).not.toContain(VIA_HEADER);
    }
  });
  it('previews get no terminal token', () => {
    expect(forwardRequestHeaders(all, { upgrade: false, preview: true })['x-halugraph-terminal-token']).toBeUndefined();
  });
});

describe('isOwnPreviewOrigin (spec §13.7: a preview page\'s own subresources)', () => {
  const HTTPS = 'https://halugraph.example';
  it('is the public scheme + the Host header, case-insensitively, port and trailing dot as sent', () => {
    expect(isOwnPreviewOrigin('https://abcdefghijklmnop.hlgpv.example', 'abcdefghijklmnop.hlgpv.example', HTTPS)).toBe(true);
    expect(isOwnPreviewOrigin('HTTPS://ABCDEFGHIJKLMNOP.hlgpv.example', 'abcdefghijklmnop.HLGPV.example', HTTPS)).toBe(true);
    expect(isOwnPreviewOrigin('https://abcdefghijklmnop.hlgpv.example.', 'abcdefghijklmnop.hlgpv.example.', HTTPS)).toBe(true);
    expect(isOwnPreviewOrigin('http://abcdefghijklmnop.hlgpv.localhost:4040', 'abcdefghijklmnop.hlgpv.localhost:4040', 'http://hlg.localhost:4040/')).toBe(true);
  });
  it('is never another origin, scheme or port, an opaque origin, or a missing header', () => {
    const host = 'abcdefghijklmnop.hlgpv.example';
    for (const origin of ['http://abcdefghijklmnop.hlgpv.example', 'https://abcdefghijklmnoq.hlgpv.example', 'https://abcdefghijklmnop.hlgpv.example:8443', HTTPS, 'null', '', ' ', 'https://abcdefghijklmnop.hlgpv.example/']) {
      expect(isOwnPreviewOrigin(origin, host, HTTPS), origin).toBe(false);
    }
    expect(isOwnPreviewOrigin(undefined, host, HTTPS)).toBe(false);
    expect(isOwnPreviewOrigin('https://abcdefghijklmnop.hlgpv.example', undefined, HTTPS)).toBe(false);
    expect(isOwnPreviewOrigin('https://', '', HTTPS)).toBe(false);
    expect(isOwnPreviewOrigin(['https://abcdefghijklmnop.hlgpv.example', 'https://abcdefghijklmnop.hlgpv.example'] as unknown as string, host, HTTPS)).toBe(false);
  });
});

describe('refusedFetchDest', () => {
  it.each(['script', 'style', 'worker', 'sharedworker', 'serviceworker', 'audioworklet', 'paintworklet', 'SCRIPT'])('%s → refused', (d) => {
    expect(refusedFetchDest({ 'sec-fetch-dest': d })).toBe(true);
  });
  it.each(['empty', 'image', 'audio', 'video', 'document', 'iframe', 'websocket', undefined])('%s → allowed', (d) => {
    expect(refusedFetchDest(d === undefined ? {} : { 'sec-fetch-dest': d })).toBe(false);
  });
});

describe('filterResponseHeaders (spec §13.6 response allowlist)', () => {
  const hostile: IncomingHttpHeaders = {
    'content-type': 'application/json',
    'content-length': '2',
    'content-encoding': 'gzip',
    'content-range': 'bytes 0-1/2',
    'accept-ranges': 'bytes',
    etag: '"e"',
    'last-modified': 'Tue',
    'cache-control': 'private',
    'content-disposition': 'inline',
    vary: 'Accept',
    allow: 'GET',
    'retry-after': '2',
    'x-halugraph-build': 'b1',
    'x-halugraph-workspace-key': 'k',
    'set-cookie': ['__Host-halugraph=evil; Path=/'],
    location: 'https://evil.example/',
    'clear-site-data': '"*"',
    refresh: '0; url=https://evil.example',
    link: '<https://evil.example>; rel=preload',
    'service-worker-allowed': '/',
    'access-control-allow-origin': '*',
    'content-security-policy': "default-src *",
    'strict-transport-security': 'max-age=0',
    'x-frame-options': 'ALLOWALL',
    upgrade: 'websocket',
    connection: 'upgrade',
    'sec-websocket-accept': 'acc',
    'sec-websocket-protocol': 'p',
    'sec-websocket-extensions': 'permessage-deflate',
  };
  it('keeps only the allowlist', () => {
    expect(filterResponseHeaders(hostile, { upgrade: false })).toEqual({
      'content-type': 'application/json',
      'content-length': '2',
      'content-encoding': 'gzip',
      'content-range': 'bytes 0-1/2',
      'accept-ranges': 'bytes',
      etag: '"e"',
      'last-modified': 'Tue',
      'cache-control': 'private',
      'content-disposition': 'inline',
      vary: 'Accept',
      allow: 'GET',
      'retry-after': '2',
      'x-halugraph-build': 'b1',
    });
  });
  it('101 also keeps Upgrade, Connection, Sec-WebSocket-Accept / Protocol', () => {
    const h = filterResponseHeaders(hostile, { upgrade: true });
    expect(h).toMatchObject({ upgrade: 'websocket', connection: 'upgrade', 'sec-websocket-accept': 'acc', 'sec-websocket-protocol': 'p' });
    expect(h['sec-websocket-extensions']).toBeUndefined();
    expect(h['set-cookie']).toBeUndefined();
  });
});

describe('isScriptingType', () => {
  it.each([
    'text/javascript',
    'application/javascript',
    'application/x-javascript',
    'text/ecmascript',
    'application/ecmascript',
    'text/jscript',
    'text/livescript',
    'text/javascript1.5',
    'application/wasm',
    'TEXT/JavaScript; charset=utf-8',
    'text/javascript;goal=module',
  ])('%s is scripting', (t) => expect(isScriptingType(t)).toBe(true));
  it.each(['application/json', 'text/plain', 'image/png', 'text/html', 'application/octet-stream', ''])('%s is not', (t) => expect(isScriptingType(t)).toBe(false));
});

describe('proxiedResponse (untrusted answers, spec §13.6)', () => {
  const base = { method: 'GET', publicUrl: ORIGIN };
  it('an API answer must be JSON; adds the forced headers and no-store when the upstream sent none', () => {
    const v = proxiedResponse({ ...base, status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'set-cookie': ['a=b'] }, kind: 'api' });
    expect(v).toEqual({
      ok: true,
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'cross-origin-resource-policy': 'same-origin',
        'referrer-policy': 'same-origin',
        'cache-control': 'no-store',
        'x-robots-tag': 'noindex, nofollow',
        'strict-transport-security': 'max-age=31536000; includeSubDomains',
      },
    });
    const kept = proxiedResponse({ ...base, status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'private, max-age=5' }, kind: 'api' });
    expect(kept.ok && kept.headers['cache-control']).toBe('private, max-age=5');
  });
  it.each([
    [200, { 'content-type': 'text/html' }],
    [200, {}],
    [404, { 'content-type': 'text/html; charset=utf-8' }],
    [500, { 'content-type': 'text/plain' }],
  ])('an API answer %s %j that is not JSON → invalid', (status, headers) => {
    expect(proxiedResponse({ ...base, status, headers, kind: 'api' }).ok).toBe(false);
  });
  it('bodiless API answers need no type (204, 304, HEAD, empty)', () => {
    expect(proxiedResponse({ ...base, status: 204, headers: {}, kind: 'api' }).ok).toBe(true);
    expect(proxiedResponse({ ...base, status: 304, headers: { etag: '"x"' }, kind: 'api' }).ok).toBe(true);
    expect(proxiedResponse({ ...base, method: 'HEAD', status: 200, headers: {}, kind: 'api' }).ok).toBe(true);
    expect(proxiedResponse({ ...base, status: 200, headers: { 'content-length': '0' }, kind: 'api' }).ok).toBe(true);
  });
  it.each([300, 301, 302, 303, 307, 308, 399])('any 3xx (%s) → invalid, whatever the kind', (status) => {
    expect(proxiedResponse({ ...base, status, headers: { location: '/x', 'content-type': 'application/json' }, kind: 'api' }).ok).toBe(false);
    expect(proxiedResponse({ ...base, status, headers: { location: '/x' }, kind: 'asset' }).ok).toBe(false);
  });
  it('an out-of-range status → invalid', () => {
    expect(proxiedResponse({ ...base, status: 101, headers: {}, kind: 'api' }).ok).toBe(false);
    expect(proxiedResponse({ ...base, status: 600, headers: {}, kind: 'api' }).ok).toBe(false);
  });
  it('assets: a scripting type becomes octet-stream; CSP by type; the upstream CSP is replaced', () => {
    const js = proxiedResponse({ ...base, status: 200, headers: { 'content-type': 'text/javascript', 'content-security-policy': 'default-src *' }, kind: 'asset' });
    expect(js.ok && js.headers['content-type']).toBe('application/octet-stream');
    expect(js.ok && js.headers['content-security-policy']).toBe(ASSET_CSP_SANDBOX);
    const png = proxiedResponse({ ...base, status: 200, headers: { 'content-type': 'image/png' }, kind: 'asset' });
    expect(png.ok && png.headers['content-security-policy']).toBe(ASSET_CSP_PASSIVE);
    const svg = proxiedResponse({ ...base, status: 200, headers: { 'content-type': 'image/svg+xml' }, kind: 'asset' });
    expect(svg.ok && svg.headers['content-security-policy']).toBe(ASSET_CSP_SANDBOX);
    const html = proxiedResponse({ ...base, status: 200, headers: { 'content-type': 'text/html' }, kind: 'asset' });
    expect(html.ok && html.headers['content-security-policy']).toBe(ASSET_CSP_SANDBOX);
    const none = proxiedResponse({ ...base, status: 200, headers: {}, kind: 'asset' });
    expect(none.ok && none.headers['content-security-policy']).toBe(ASSET_CSP_SANDBOX);
  });
  it('X-Robots-Tag: noindex, nofollow is forced on every proxied answer (spec §13.14 Private answers): a workspace cannot make one indexable', () => {
    for (const kind of ['api', 'asset'] as const) {
      for (const robots of [undefined, 'all', 'index, follow', 'noindex', ['all', 'index']]) {
        const v = proxiedResponse({ ...base, status: 200, headers: { 'content-type': kind === 'api' ? 'application/json' : 'image/png', ...(robots === undefined ? {} : { 'x-robots-tag': robots as string }) }, kind });
        expect(v.ok && v.headers['x-robots-tag'], `${kind} ${JSON.stringify(robots)}`).toBe('noindex, nofollow');
      }
    }
  });
  it('no HSTS over http', () => {
    const v = proxiedResponse({ ...base, publicUrl: 'http://hlg.localhost:1', status: 200, headers: { 'content-type': 'application/json' }, kind: 'api' });
    expect(v.ok && v.headers['strict-transport-security']).toBeUndefined();
  });
  it('a 401 from the workspace → invalid (502): signed out is the gateway’s word, never the workspace’s (spec §13.6)', () => {
    expect(proxiedResponse({ ...base, status: 401, headers: { 'content-type': 'application/json' }, kind: 'api' })).toEqual({ ok: false, reason: expect.stringMatching(/401/) });
    expect(proxiedResponse({ ...base, status: 401, headers: { 'content-type': 'image/png' }, kind: 'asset' }).ok).toBe(false);
    // the other refusals stay the workspace's
    expect(proxiedResponse({ ...base, status: 403, headers: { 'content-type': 'application/json' }, kind: 'api' }).ok).toBe(true);
    expect(proxiedResponse({ ...base, status: 404, headers: { 'content-type': 'application/json' }, kind: 'api' }).ok).toBe(true);
  });
  it.each([
    ['public, max-age=31536000', 'private, max-age=31536000'],
    ['PUBLIC, Max-Age=60, immutable', 'private, Max-Age=60, immutable'],
    ['max-age=60, s-maxage=600, proxy-revalidate', 'private, max-age=60'],
    ['max-age=5', 'private, max-age=5'],
    ['private="set-cookie", max-age=5', 'private, max-age=5'],
    ['private, max-age=31536000, immutable', 'private, max-age=31536000, immutable'],
    ['no-store', 'no-store'],
    ['no-cache', 'private, no-cache'],
    ['', 'no-store'],
    [' , ,', 'no-store'],
  ])('a workspace never makes its answer shared-cacheable: Cache-Control %j → %j', (upstream, expected) => {
    for (const kind of ['api', 'asset'] as const) {
      const v = proxiedResponse({ ...base, status: 200, headers: { 'content-type': 'application/json', 'cache-control': upstream }, kind });
      expect(v.ok && v.headers['cache-control']).toBe(expected);
    }
  });
});

describe('previewResponseHeaders (spec §13.7)', () => {
  it('keeps the build\'s own headers except Set-Cookie and Service-Worker-Allowed; adds the preview headers', () => {
    const h = previewResponseHeaders(
      {
        'content-type': 'text/html',
        'set-cookie': ['a=b'],
        'service-worker-allowed': '/',
        'content-security-policy': "script-src 'self'",
        'cache-control': 'max-age=100',
        'x-custom': 'kept',
        connection: 'keep-alive',
        'transfer-encoding': 'chunked',
        'keep-alive': 'timeout=5',
      },
      ORIGIN,
    );
    expect(h).toEqual({
      'content-type': 'text/html',
      'x-custom': 'kept',
      'content-security-policy': ["script-src 'self'", `frame-ancestors ${ORIGIN}`],
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex, nofollow',
      'cache-control': 'private, no-store',
      'cross-origin-resource-policy': 'same-origin',
      'x-content-type-options': 'nosniff',
      'strict-transport-security': 'max-age=31536000; includeSubDomains',
    });
  });
  it('private, no-store and CORP same-origin replace a build\'s own (any spelling); HSTS over https only (spec §13.7 Preview access)', () => {
    const h = previewResponseHeaders(
      { 'content-type': 'image/png', 'Cache-Control': 'public, max-age=31536000, immutable', 'cross-origin-resource-policy': 'cross-origin', 'Cross-Origin-Resource-Policy': 'cross-origin', 'strict-transport-security': 'max-age=1' } as IncomingHttpHeaders,
      'http://hlg.localhost:4321',
    );
    expect(h['cache-control']).toBe('private, no-store');
    expect(h['cross-origin-resource-policy']).toBe('same-origin');
    expect(h['strict-transport-security']).toBeUndefined();
    expect(Object.keys(h).filter((k) => k.toLowerCase() === 'cache-control' || k.toLowerCase() === 'cross-origin-resource-policy')).toHaveLength(2);
    expect(previewResponseHeaders({}, ORIGIN)['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
  });
  it('a build\'s Set-Cookie, Service-Worker-Allowed and Clear-Site-Data never pass (the only cookies of a preview host are the gateway\'s)', () => {
    const h = previewResponseHeaders({ 'Set-Cookie': ['__Host-halugraph-preview=planted; Path=/'], 'SERVICE-WORKER-ALLOWED': '/', 'clear-site-data': '"cookies"' } as IncomingHttpHeaders, ORIGIN);
    expect(Object.keys(h).map((k) => k.toLowerCase())).not.toEqual(expect.arrayContaining(['set-cookie']));
    for (const k of ['set-cookie', 'service-worker-allowed', 'clear-site-data']) expect(Object.keys(h).map((x) => x.toLowerCase())).not.toContain(k);
  });
  it('drops Clear-Site-Data: a same-site preview must not sign the user out of halugraph (spec §13.7)', () => {
    const h = previewResponseHeaders({ 'content-type': 'text/html', 'clear-site-data': '"cookies", "storage"', 'Clear-Site-Data': '"*"' } as IncomingHttpHeaders, ORIGIN);
    expect(Object.keys(h).map((k) => k.toLowerCase())).not.toContain('clear-site-data');
  });
});

describe('proxyPathProblem (no way out of /p/<slug>/ or /pv/<slug>/)', () => {
  it.each([
    '/api/../../control/projects',
    '/api/%2e%2e/control',
    '/api/%2E./x',
    '/api/./x',
    '/api/.%2e/x',
    '/api/a%2fb',
    '/api/a%5Cb',
    '/api/a\\b',
    '/api/a%00',
    '/api//x',
    '//control',
    '/api/a\u0001',
    '/api/ü',
    '/api/a b',
    'api/x',
  ])('%j → refused', (p) => {
    expect(proxyPathProblem(p)).not.toBeNull();
  });
  it.each(['/', '/api/state', '/api/assets/abc-file.png', '/api/agent/status/a%20b', '/preview/abc/', '/api/x/'])('%j → fine', (p) => {
    expect(proxyPathProblem(p)).toBeNull();
  });
});

describe('classifyProjectPath (spec §13.2, §13.6)', () => {
  it.each([
    ['GET', '/', 'page'],
    ['GET', '/graphs/main', 'page'],
    ['GET', '/main.js', 'not-found'],
    ['GET', '/favicon.ico', 'not-found'],
    ['GET', '/api/state', 'api'],
    ['POST', '/api/save', 'api'],
    ['GET', '/api', 'api'],
    ['POST', '/api/shutdown', 'blocked'],
    ['POST', '/API/Shutdown', 'blocked'],
    ['POST', '/api/shutdown/', 'blocked'],
    ['POST', '/%61pi/shutdown', 'blocked'],
    ['POST', '/api/%73hutdown', 'blocked'],
    ['GET', '/mcp', 'blocked'],
    ['POST', '/MCP/', 'blocked'],
    ['GET', '/mcp/x', 'blocked'],
    ['POST', '/api/git/push', 'git'],
    ['POST', '/Api/Git/push', 'git'],
    ['GET', '/api/git', 'git'],
    ['PUT', '/api/assets', 'asset-upload'],
    ['PUT', '/API/assets/', 'asset-upload'],
    ['GET', '/api/assets', 'api'],
    ['GET', '/api/assets/abc-x.svg', 'asset'],
    ['HEAD', '/api/Assets/abc-x.svg', 'asset'],
    ['DELETE', '/api/assets/abc-x.svg', 'api'],
    ['GET', '/api/assets/a/b', 'api'],
    ['GET', '/preview/abc/', 'preview'],
    ['GET', '/preview', 'preview'],
    ['GET', '/Preview/latest/', 'preview'],
    ['GET', '/ws', 'ws'],
    ['GET', '/WS/', 'ws'],
    ['GET', '/ws/terminal/abc123', 'terminal'],
    ['GET', '/ws/terminal', 'not-found'],
    ['GET', '/ws/other', 'not-found'],
    ['GET', '/ws/terminal/a/b', 'not-found'],
  ])('%s %s → %s', (method, rest, kind) => {
    expect(classifyProjectPath(method, rest)).toBe(kind);
  });
});

describe('checkPublicRequest (spec §13.3)', () => {
  const facts = (over: Partial<RequestFacts> & { headers?: IncomingHttpHeaders }): RequestFacts => ({
    method: 'GET',
    headers: {},
    publicOrigin: ORIGIN,
    isAssetUpload: false,
    isApi: false,
    isPage: false,
    upgrade: false,
    ...over,
  });
  it('OPTIONS → 405, Service-Worker: script → 403', () => {
    expect(checkPublicRequest(facts({ method: 'OPTIONS' }))?.status).toBe(405);
    expect(checkPublicRequest(facts({ headers: { 'service-worker': 'script' } }))?.status).toBe(403);
  });
  it('mutating methods need the exact Origin — a missing one too', () => {
    const json = { 'content-type': 'application/json' };
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(checkPublicRequest(facts({ method, headers: json }))?.status).toBe(403);
      expect(checkPublicRequest(facts({ method, headers: { ...json, origin: 'https://evil.example' } }))?.status).toBe(403);
      expect(checkPublicRequest(facts({ method, headers: { ...json, origin: 'https://halugraph.com.evil.example' } }))?.status).toBe(403);
      expect(checkPublicRequest(facts({ method, headers: { ...json, origin: 'null' } }))?.status).toBe(403);
      expect(checkPublicRequest(facts({ method, headers: { ...json, origin: 'https://abcdefghijklmnop.halugraph-preview.com' } }))?.status).toBe(403);
      expect(checkPublicRequest(facts({ method, headers: { ...json, origin: ORIGIN } }))).toBeNull();
    }
  });
  it('mutating methods need JSON, except the raw upload PUT …/api/assets (with a non-safelisted type)', () => {
    const o = { origin: ORIGIN };
    for (const t of [undefined, 'text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/jsonx']) {
      expect(checkPublicRequest(facts({ method: 'POST', headers: { ...o, ...(t ? { 'content-type': t } : {}) } }))?.status).toBe(415);
    }
    expect(checkPublicRequest(facts({ method: 'POST', headers: { ...o, 'content-type': 'Application/JSON; charset=utf-8' } }))).toBeNull();
    expect(checkPublicRequest(facts({ method: 'PUT', isAssetUpload: true, headers: { ...o, 'content-type': 'image/png' } }))).toBeNull();
    expect(checkPublicRequest(facts({ method: 'PUT', isAssetUpload: true, headers: { ...o, 'content-type': 'text/plain' } }))?.status).toBe(415);
    expect(checkPublicRequest(facts({ method: 'PUT', isAssetUpload: true, headers: o }))?.status).toBe(415);
  });
  it('upgrades need the exact Origin', () => {
    expect(checkPublicRequest(facts({ upgrade: true }))?.status).toBe(403);
    expect(checkPublicRequest(facts({ upgrade: true, headers: { origin: 'https://evil.example' } }))?.status).toBe(403);
    expect(checkPublicRequest(facts({ upgrade: true, headers: { origin: ORIGIN } }))).toBeNull();
  });
  it('Sec-Fetch-Site other than same-origin: only a top-level navigation to a page', () => {
    const nav = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    for (const site of ['cross-site', 'same-site', 'none']) {
      expect(checkPublicRequest(facts({ isPage: true, headers: { ...nav, 'sec-fetch-site': site } }))).toBeNull();
      expect(checkPublicRequest(facts({ isApi: true, headers: { ...nav, 'sec-fetch-site': site } }))?.status).toBe(403);
      expect(checkPublicRequest(facts({ isPage: true, headers: { 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image', 'sec-fetch-site': site } }))?.status).toBe(403);
      expect(checkPublicRequest(facts({ isPage: true, headers: { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe', 'sec-fetch-site': site } }))?.status).toBe(403);
      expect(checkPublicRequest(facts({ isApi: true, headers: { 'sec-fetch-mode': 'cors', 'sec-fetch-site': site } }))?.status).toBe(403);
    }
    expect(checkPublicRequest(facts({ isApi: true, headers: { 'sec-fetch-site': 'same-origin' } }))).toBeNull();
    expect(checkPublicRequest(facts({ isApi: true }))).toBeNull();
  });
  it('names the refusals for the audit log with the reasons of spec §13.10 (a header value never becomes one)', () => {
    expect(checkPublicRequest(facts({ method: 'POST', headers: { 'content-type': 'application/json' } }))?.audit).toBe('origin-missing');
    expect(checkPublicRequest(facts({ method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' } }))?.audit).toBe('origin-mismatch');
    for (const site of ['cross-site', 'same-site', 'none']) expect(checkPublicRequest(facts({ isApi: true, headers: { 'sec-fetch-site': site } }))?.audit).toBe(`fetch-site-${site}`);
    for (const site of ['Cross-Site', ' same-site ']) expect(checkPublicRequest(facts({ isApi: true, headers: { 'sec-fetch-site': site } }))?.audit).toBe(`fetch-site-${site.trim().toLowerCase()}`);
    for (const site of ['evil', 'x'.repeat(5000), 'ghp_' + 'A'.repeat(36), 'cross-site, same-origin']) {
      expect(checkPublicRequest(facts({ isApi: true, headers: { 'sec-fetch-site': site } }))).toMatchObject({ status: 403, audit: 'fetch-site-other' });
    }
  });
  it('the one frame navigation another site may make: GET /_/preview-handoff (spec §13.3, §13.7 Preview access)', () => {
    const frame = (dest: string, site: string) => ({ 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': dest, 'sec-fetch-site': site });
    for (const site of ['same-site', 'cross-site', 'none', 'same-origin']) {
      for (const dest of ['iframe', 'frame', 'document']) {
        expect(checkPublicRequest(facts({ isPage: true, previewHandoff: true, headers: frame(dest, site) })), `${dest} ${site}`).toBeNull();
      }
    }
    // still refused, with the audit reason: the same request as POST, a fetch, a subresource, a frame to any other page
    const refusals: [string, Partial<RequestFacts>][] = [
      ['POST', { method: 'POST', isPage: true, previewHandoff: true, headers: { ...frame('iframe', 'cross-site'), origin: ORIGIN, 'content-type': 'application/json' } }],
      ['HEAD', { method: 'HEAD', isPage: true, previewHandoff: true, headers: frame('iframe', 'cross-site') }],
      ['mode cors', { isPage: true, previewHandoff: true, headers: { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', 'sec-fetch-site': 'cross-site' } }],
      ['dest script', { isPage: true, previewHandoff: true, headers: { 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script', 'sec-fetch-site': 'cross-site' } }],
      ['dest object', { isPage: true, previewHandoff: true, headers: { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'object', 'sec-fetch-site': 'cross-site' } }],
      ['iframe to /_/api/me', { isApi: true, headers: frame('iframe', 'cross-site') }],
      ['iframe to /alice/', { isPage: true, headers: frame('iframe', 'cross-site') }],
      ['iframe to /alice/p/', { isPage: true, headers: frame('iframe', 'same-site') }],
      ['iframe to /_/signin', { isPage: true, headers: frame('iframe', 'cross-site') }],
    ];
    for (const [what, f] of refusals) {
      const r = checkPublicRequest(facts(f));
      expect(r?.status, what).toBe(403);
      expect(r?.audit, what).toMatch(/^fetch-site-/);
    }
  });
  it('a cross-site POST navigation (a form) is still refused', () => {
    const r = checkPublicRequest(facts({ method: 'POST', isPage: true, headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' } }));
    expect(r?.status).toBe(403);
  });
  it('a public file (spec §13.14: robots.txt, the icons, the og picture): GET / HEAD from any site passes — a chat app shows the picture from its own origin', () => {
    const image = { 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' };
    for (const site of ['cross-site', 'same-site', 'none', 'evil']) {
      for (const method of ['GET', 'HEAD']) {
        for (const headers of [image, { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' }, { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }, {}]) {
          expect(checkPublicRequest(facts({ method, isPage: true, isPublicFile: true, headers: { ...headers, 'sec-fetch-site': site } })), `${method} ${site} ${JSON.stringify(headers)}`).toBeNull();
        }
      }
    }
  });
  it('a public file is not exempt from the rest: a mutating method meets the Origin and Fetch Metadata checks, OPTIONS 405, a service worker 403', () => {
    const cross = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' };
    const json = { 'content-type': 'application/json' };
    expect(checkPublicRequest(facts({ method: 'POST', isPublicFile: true, headers: { ...cross, ...json } }))).toMatchObject({ status: 403, audit: 'origin-missing' });
    expect(checkPublicRequest(facts({ method: 'POST', isPublicFile: true, headers: { ...cross, ...json, origin: 'https://evil.example' } }))).toMatchObject({ status: 403, audit: 'origin-mismatch' });
    // the exact Origin, but from another site's page
    expect(checkPublicRequest(facts({ method: 'POST', isPublicFile: true, headers: { ...cross, ...json, origin: ORIGIN } }))).toMatchObject({ status: 403, audit: 'fetch-site-cross-site' });
    expect(checkPublicRequest(facts({ method: 'PUT', isPublicFile: true, headers: { ...cross, ...json, origin: ORIGIN } }))?.status).toBe(403);
    expect(checkPublicRequest(facts({ method: 'OPTIONS', isPublicFile: true, headers: cross }))?.status).toBe(405);
    expect(checkPublicRequest(facts({ isPublicFile: true, headers: { ...cross, 'service-worker': 'script' } }))?.status).toBe(403);
    expect(checkPublicRequest(facts({ isPublicFile: true, upgrade: true, headers: { ...cross, origin: ORIGIN } }))?.status).toBe(403);
  });
  it('without isPublicFile (absent or false) the behaviour is exactly as before (additive)', () => {
    const cross = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' };
    for (const isPublicFile of [undefined, false]) {
      expect(checkPublicRequest(facts({ isPage: true, ...(isPublicFile === undefined ? {} : { isPublicFile }), headers: cross }))).toMatchObject({ status: 403, audit: 'fetch-site-cross-site' });
      expect(checkPublicRequest(facts({ isPage: true, ...(isPublicFile === undefined ? {} : { isPublicFile }), headers: { ...cross, 'sec-fetch-site': 'same-origin' } }))).toBeNull();
    }
  });
});

describe('project archives (spec §13.3, §13.15): the .zip upload PUT and the download GET', () => {
  const facts = (over: Partial<RequestFacts> & { headers?: IncomingHttpHeaders }): RequestFacts => ({
    method: 'GET',
    headers: {},
    publicOrigin: ORIGIN,
    isAssetUpload: false,
    isApi: true,
    isPage: false,
    upgrade: false,
    ...over,
  });

  it('isZipUploadPath: exactly PUT /_/api/operations/<id>/upload (the gateway scope rest), in the spellings the router matches', () => {
    expect(isZipUploadPath('PUT', '/api/operations/op_abc/upload')).toBe(true);
    expect(isZipUploadPath('PUT', '/api/operations/op_abc/upload/')).toBe(true);
    expect(isZipUploadPath('PUT', '/API/Operations/op_abc/UPLOAD')).toBe(true);
    for (const [m, rest] of [
      ['POST', '/api/operations/op_abc/upload'],
      ['GET', '/api/operations/op_abc/upload'],
      ['PUT', '/api/operations/op_abc'],
      ['PUT', '/api/operations//upload'],
      ['PUT', '/api/operations/op_abc/upload/x'],
      ['PUT', '/api/projects/op_abc/upload'],
      ['PUT', '/api/assets'],
    ] as const) expect(isZipUploadPath(m, rest), `${m} ${rest}`).toBe(false);
  });

  it('the upload PUT: the exact Origin, and the type exactly application/zip (else 415: a form type can never upload)', () => {
    const o = { origin: ORIGIN };
    expect(checkPublicRequest(facts({ method: 'PUT', isZipUpload: true, headers: { ...o, 'content-type': 'application/zip' } }))).toBeNull();
    expect(checkPublicRequest(facts({ method: 'PUT', isZipUpload: true, headers: { ...o, 'content-type': ' Application/ZIP ' } }))).toBeNull();
    for (const t of [undefined, 'text/plain', 'multipart/form-data; boundary=x', 'application/x-www-form-urlencoded', 'application/json', 'application/zip; charset=binary', 'application/x-zip-compressed', 'application/octet-stream']) {
      const r = checkPublicRequest(facts({ method: 'PUT', isZipUpload: true, headers: { ...o, ...(t ? { 'content-type': t } : {}) } }));
      expect(r?.status, String(t)).toBe(415);
    }
    expect(checkPublicRequest(facts({ method: 'PUT', isZipUpload: true, headers: { 'content-type': 'application/zip' } }))?.status).toBe(403);
    expect(checkPublicRequest(facts({ method: 'PUT', isZipUpload: true, headers: { origin: 'https://evil.example', 'content-type': 'application/zip' } }))?.status).toBe(403);
    // a cross-site request is refused even with the right type and Origin header
    expect(checkPublicRequest(facts({ method: 'PUT', isZipUpload: true, headers: { ...o, 'content-type': 'application/zip', 'sec-fetch-site': 'cross-site' } }))?.status).toBe(403);
    // application/zip is the upload's type only: any other mutating request still needs JSON
    expect(checkPublicRequest(facts({ method: 'POST', headers: { ...o, 'content-type': 'application/zip' } }))?.status).toBe(415);
    expect(checkPublicRequest(facts({ method: 'PUT', isAssetUpload: true, headers: { ...o, 'content-type': 'application/zip' } }))).toBeNull();
  });

  it('the download GET /_/api/downloads/<token> is an API path: a same-origin navigation passes, a cross-site one is refused', () => {
    const nav = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    expect(checkPublicRequest(facts({ headers: { ...nav, 'sec-fetch-site': 'same-origin' } }))).toBeNull();
    expect(checkPublicRequest(facts({ headers: { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'empty', 'sec-fetch-site': 'same-origin' } }))).toBeNull();
    for (const site of ['cross-site', 'same-site', 'none']) expect(checkPublicRequest(facts({ headers: { ...nav, 'sec-fetch-site': site } }))).toMatchObject({ status: 403, audit: `fetch-site-${site}` });
  });
});

describe('loggedPath: a download link\'s token never reaches a log or audit line (spec §13.10, §13.15)', () => {
  it('writes every spelling of /_/api/downloads/<token> as /_/api/downloads/…', () => {
    const tok = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd';
    for (const p of [`/_/api/downloads/${tok}`, `/_/API/Downloads/${tok}`, `//_//api//downloads/${tok}`, `/_/api/%64ownloads/${tok}`, `/_/api/downloads%2f${tok}`, '/_/api/downloads', `/_/api/downloads/${tok}/x`]) {
      expect(loggedPath(p), p).toBe('/_/api/downloads/…');
    }
    for (const p of ['/_/api/me', '/alice/synth/api/downloads/x', '/_/api/downloadsx/y', '/_/api/projects/a/download']) expect(loggedPath(p), p).toBe(p);
  });
});

describe('loggedPath: what an assistant was given is not in a log line (spec §13.10, §13.19)', () => {
  it('drops the query of the assistants’ addresses', () => {
    for (const p of ['/_/oauth/authorize?state=x', '/_/OAuth/authorize?code=x', '//_//oauth/token?code=x', '/_/%6fauth/authorize?state=x']) expect(loggedPath(p), p).not.toContain('=x');
    expect(loggedPath('/_/oauthx?a=b')).toBe('/_/oauthx?a=b');
  });
});
