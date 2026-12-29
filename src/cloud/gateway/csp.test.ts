import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assetCsp,
  CLEAR_SITE_DATA,
  connectPageHeaders,
  FEATURED_IMAGE_CSP,
  FEATURED_PERMISSIONS_POLICY,
  featuredImageHeaders,
  featuredPageCsp,
  featuredPageHeaders,
  HANDOFF_PAGE_CSP,
  handoffPageHeaders,
  hstsHeaders,
  inlineScriptHashes,
  leadsToConnect,
  pageCsp,
  PLAIN_PAGE_CSP,
  plainPageHeaders,
  previewFrameAncestors,
  previewPageCsp,
  previewPageHeaders,
  previewPolicyHeaders,
  PUBLIC_PAGE_CSP,
  publicPageHeaders,
  publishApexHsts,
  siteFileHeaders,
  sitePageHeaders,
  uiPageHeaders,
} from './csp';

const sha = (s: string) => `'sha256-${createHash('sha256').update(s, 'utf8').digest('base64')}'`;

const PROD = { publicUrl: 'https://halugraph.com', previewDomain: 'halugraph-preview.com', previewPort: null };
const DEV = { publicUrl: 'http://hlg.localhost:4321', previewDomain: 'hlgpv.localhost', previewPort: 4321 };

describe('inlineScriptHashes (CSP hashes of index.html, spec §13.6)', () => {
  it('hashes every inline script exactly as the browser does, and skips external ones', () => {
    const a = '\n  console.log("a ü");\n';
    const b = 'window.x = 1;';
    const html = `<!doctype html><head><script>${a}</script><SCRIPT type="module">${b}</SCRIPT>
      <script type="module" crossorigin src="./assets/index.js"></script><script src='x.js' ></script></head>`;
    expect(inlineScriptHashes(html)).toEqual([sha(a), sha(b)]);
  });
  it('finds the inline script of the real src/ui/index.html (one, the theme painter)', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', '..', 'ui', 'index.html'), 'utf8');
    const hashes = inlineScriptHashes(html);
    expect(hashes).toHaveLength(1);
    const body = /<script>([\s\S]*?)<\/script>/.exec(html)![1];
    expect(hashes[0]).toBe(sha(body));
  });
  it('an empty script, attributes with ">" in quotes and no scripts at all', () => {
    expect(inlineScriptHashes('<p>none</p>')).toEqual([]);
    expect(inlineScriptHashes('<script></script>')).toEqual([sha('')]);
    expect(inlineScriptHashes('<script data-x="a>b">x()</script>')).toEqual([sha('x()')]);
    expect(inlineScriptHashes('<script data-src="y">z()</script>')).toEqual([sha('z()')]);
  });
});

describe('pageCsp (the UI page and the dashboard)', () => {
  it('is exactly the policy of §13.6 over https', () => {
    const csp = pageCsp({ ...PROD, scriptPath: '/_/ui/', scriptHashes: ["'sha256-abc='"] });
    expect(csp).toBe(
      "default-src 'none'; script-src https://halugraph.com/_/ui/ 'sha256-abc='; style-src 'self' 'unsafe-inline'; font-src 'self' data:; " +
        "img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' wss://halugraph.com; worker-src 'self' blob:; " +
        "frame-src https://*.halugraph-preview.com 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'; object-src 'none'; manifest-src 'none'",
    );
  });
  it('development: ws:// and the preview port', () => {
    const csp = pageCsp({ ...DEV, scriptPath: '/_/dash/', scriptHashes: [] });
    expect(csp).toContain('script-src http://hlg.localhost:4321/_/dash/;');
    expect(csp).toContain("connect-src 'self' ws://hlg.localhost:4321;");
    expect(csp).toContain("frame-src http://*.hlgpv.localhost:4321 'self';");
  });
  it("frames the project's previews and its own origin: the attachment viewer frames a PDF from …/api/assets (sandboxed by the asset CSP), and that must not be a CSP violation", () => {
    const frame = pageCsp({ ...PROD, scriptPath: '/_/ui/', scriptHashes: [] })
      .split(';')
      .map((d) => d.trim())
      .find((d) => d.startsWith('frame-src'))!;
    expect(frame.split(' ').slice(1).sort()).toEqual(["'self'", 'https://*.halugraph-preview.com']);
  });
  it('never allows inline script without a hash, eval or a wildcard script source', () => {
    const csp = pageCsp({ ...PROD, scriptPath: '/_/ui/', scriptHashes: [] });
    const script = csp.split(';').find((d) => d.trim().startsWith('script-src'))!;
    expect(script).not.toMatch(/unsafe-inline|unsafe-eval|\*|'self'|data:|blob:/);
  });
});

describe('page headers', () => {
  it('the UI page: the security headers of §13.6, HSTS only over https', () => {
    const h = uiPageHeaders(PROD, 'CSP');
    expect(h).toMatchObject({
      'content-security-policy': 'CSP',
      'strict-transport-security': 'max-age=31536000; includeSubDomains',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'same-origin',
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-resource-policy': 'same-origin',
      'x-frame-options': 'SAMEORIGIN',
      'cache-control': 'no-store',
    });
    expect(uiPageHeaders(DEV, 'CSP')['strict-transport-security']).toBeUndefined();
    expect(hstsHeaders('http://x')).toEqual({});
  });
  it("(assistants, spec §13.19 The page) the consent page: the dashboard's headers, but framed by nobody, framing nothing, its opener kept", () => {
    const h = connectPageHeaders(PROD, ["'sha256-abc='"]);
    const plain = uiPageHeaders(PROD, pageCsp({ ...PROD, scriptPath: '/_/dash/', scriptHashes: ["'sha256-abc='"] }));
    const { 'content-security-policy': csp, 'x-frame-options': frame, 'cross-origin-opener-policy': opener, ...rest } = h;
    const { 'content-security-policy': plainCsp, 'x-frame-options': _f, 'cross-origin-opener-policy': _o, ...plainRest } = plain;
    expect(rest).toEqual(plainRest);
    expect([frame, opener]).toEqual(['DENY', 'unsafe-none']);
    const changed = plainCsp.split('; ').filter((d) => !csp.split('; ').includes(d));
    expect(changed.map((d) => d.split(' ')[0])).toEqual(['frame-src', 'frame-ancestors']);
    expect(csp).toContain("frame-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
  });
  it('(assistants) leadsToConnect: exactly the return /_/oauth/authorize writes', () => {
    expect(leadsToConnect('/_/connect?request=Ab-_9')).toBe(true);
    for (const no of [null, '', '/', '/_/connect', '/_/connect?request=', '/_/connect?request=a&b=c', '/_/connect?request=a#x', '//evil/_/connect?request=a', '/_/connect/?request=a', '/_/connect?request=a\n', `/_/connect?request=${'a'.repeat(101)}`]) expect(leadsToConnect(no), String(no)).toBe(false);
  });
  it('server-rendered pages run no script at all', () => {
    const h = plainPageHeaders(PROD);
    expect(h['content-security-policy']).toMatch(/default-src 'none'/);
    expect(h['content-security-policy']).not.toMatch(/script-src/);
    expect(h['content-security-policy']).toMatch(/frame-ancestors 'none'/);
  });
});

describe('assetCsp (GET …/api/assets/<file>, spec §13.6)', () => {
  it.each([
    ['image/png', false],
    ['image/jpeg; q=1', false],
    ['IMAGE/WEBP', false],
    ['audio/mpeg', false],
    ['video/mp4', false],
    ['font/woff2', false],
    ['image/svg+xml', true],
    ['image/svg+xml; charset=utf-8', true],
    ['text/html', true],
    ['application/pdf', true],
    ['application/octet-stream', true],
    ['', true],
    ['garbage', true],
  ])('%s → sandboxed %s', (type, sandboxed) => {
    const csp = assetCsp(type);
    if (sandboxed) expect(csp).toBe("sandbox; default-src 'none'; frame-ancestors 'self'");
    else expect(csp).toBe("default-src 'none'; img-src 'self'; media-src 'self'; frame-ancestors 'self'");
  });
});

describe('preview access pages (spec §13.7 Preview access)', () => {
  const directives = (csp: string) => csp.split(';').map((d) => d.trim());
  it('the response policy of preview hosts: private, no-store; CORP same-origin; no-referrer; noindex; nosniff; HSTS over https only', () => {
    expect(previewPolicyHeaders(PROD.publicUrl)).toEqual({
      'cache-control': 'private, no-store',
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex, nofollow',
      'x-content-type-options': 'nosniff',
      'strict-transport-security': 'max-age=31536000; includeSubDomains',
    });
    expect(previewPolicyHeaders(DEV.publicUrl)['strict-transport-security']).toBeUndefined();
  });
  it('a preview host\'s own pages: the plain policy, framed only by the public origin, no X-Frame-Options', () => {
    expect(directives(previewPageCsp(PROD.publicUrl))).toEqual(directives(PLAIN_PAGE_CSP).map((d) => (d.startsWith('frame-ancestors') ? 'frame-ancestors https://halugraph.com' : d)));
    const h = previewPageHeaders(PROD.publicUrl);
    expect(h['content-security-policy']).toBe(previewPageCsp(PROD.publicUrl));
    expect(h['x-frame-options']).toBeUndefined();
    expect(h).toMatchObject(previewPolicyHeaders(PROD.publicUrl));
    expect(previewPageCsp(DEV.publicUrl)).toContain('frame-ancestors http://hlg.localhost:4321');
  });
  it('a hand-off page on the main site: the plain policy with no script source, frame-ancestors \'self\' and SAMEORIGIN', () => {
    expect(directives(HANDOFF_PAGE_CSP)).toEqual(directives(PLAIN_PAGE_CSP).map((d) => (d.startsWith('frame-ancestors') ? "frame-ancestors 'self'" : d)));
    expect(HANDOFF_PAGE_CSP).not.toMatch(/script-src/);
    const h = handoffPageHeaders(PROD);
    expect(h).toMatchObject({
      'content-security-policy': HANDOFF_PAGE_CSP,
      'x-frame-options': 'SAMEORIGIN',
      'cache-control': 'private, no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'strict-transport-security': 'max-age=31536000; includeSubDomains',
    });
    expect(handoffPageHeaders(DEV)['strict-transport-security']).toBeUndefined();
  });
  it('other plain pages are unchanged', () => {
    expect(plainPageHeaders(PROD)).toMatchObject({ 'content-security-policy': PLAIN_PAGE_CSP, 'x-frame-options': 'DENY', 'cache-control': 'no-store', 'referrer-policy': 'same-origin' });
    expect(PLAIN_PAGE_CSP).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  });
});

describe('the public pages (spec §13.14 The landing page, Private answers)', () => {
  it('PUBLIC_PAGE_CSP: the plain policy plus the page\'s own pictures (img-src \'self\'), still no script source', () => {
    expect(PUBLIC_PAGE_CSP).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    expect(PUBLIC_PAGE_CSP).not.toMatch(/script-src|unsafe-eval|\*/);
  });
  it('plainPageHeaders carry X-Robots-Tag: noindex, nofollow (every gateway page is private, on preview hosts too)', () => {
    expect(plainPageHeaders(PROD)['x-robots-tag']).toBe('noindex, nofollow');
    expect(plainPageHeaders(DEV)['x-robots-tag']).toBe('noindex, nofollow');
    expect(handoffPageHeaders(PROD)['x-robots-tag']).toBe('noindex, nofollow');
    expect(previewPageHeaders(PROD.publicUrl)['x-robots-tag']).toBe('noindex, nofollow');
  });
  it('publicPageHeaders = plainPageHeaders without x-robots-tag, with PUBLIC_PAGE_CSP', () => {
    for (const o of [PROD, DEV]) {
      const { 'x-robots-tag': robots, ...rest } = plainPageHeaders(o);
      expect(robots).toBe('noindex, nofollow');
      expect(publicPageHeaders(o)).toEqual({ ...rest, 'content-security-policy': PUBLIC_PAGE_CSP });
      expect('x-robots-tag' in publicPageHeaders(o)).toBe(false);
    }
  });
});

describe('previewFrameAncestors', () => {
  it('only the public origin may frame a preview', () => {
    expect(previewFrameAncestors('https://halugraph.com')).toBe('frame-ancestors https://halugraph.com');
  });
});

describe('published sites (spec §13.13 Headers)', () => {
  it('sitePageHeaders: the plain policy, nosniff, CORP same-origin, DENY, no-store, strict-origin-when-cross-origin, the site host\'s HSTS — never X-Robots-Tag', () => {
    const h = sitePageHeaders('https://halugraph.com');
    expect(h).toEqual({
      'content-security-policy': PLAIN_PAGE_CSP,
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
      'x-frame-options': 'DENY',
      'cache-control': 'no-store',
      'referrer-policy': 'strict-origin-when-cross-origin',
      'strict-transport-security': 'max-age=31536000',
    });
    // not plainPageHeaders: the public host's HSTS (includeSubDomains) and referrer policy, and its noindex
    expect(h['strict-transport-security']).not.toBe(plainPageHeaders({ publicUrl: 'https://halugraph.com' })['strict-transport-security']);
    expect(h['x-robots-tag']).toBeUndefined();
    expect(sitePageHeaders('https://halugraph.com', { cache: 'no-cache' })['cache-control']).toBe('no-cache');
    expect(sitePageHeaders('http://hlg.localhost:4321')['strict-transport-security']).toBeUndefined();
  });

  it('siteFileHeaders: nosniff, CORP same-origin, strict-origin-when-cross-origin, no-cache, HSTS over https; nothing else', () => {
    expect(siteFileHeaders('https://halugraph.com')).toEqual({
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'strict-origin-when-cross-origin',
      'cache-control': 'no-cache',
      'strict-transport-security': 'max-age=31536000',
    });
    expect(Object.keys(siteFileHeaders('http://hlg.localhost:4321')).sort()).toEqual(['cache-control', 'cross-origin-resource-policy', 'referrer-policy', 'x-content-type-options']);
  });

  it('the apex and www. redirect: HSTS with includeSubDomains over https', () => {
    expect(publishApexHsts('https://halugraph.com')).toEqual({ 'strict-transport-security': 'max-age=31536000; includeSubDomains' });
    expect(publishApexHsts('http://hlg.localhost:4321')).toEqual({});
  });

  it('CLEAR_SITE_DATA clears the registrable domain\'s cookies (on 200 HTML answers)', () => {
    expect(CLEAR_SITE_DATA).toEqual({ 'clear-site-data': '"cookies"' });
  });
});

describe('(featured) the Featured page and its pictures (spec §13.16 Headers)', () => {
  const HASH = 'abcDEF0123+/=';
  it('featuredPageCsp: exactly the spec\'s policy — the script\'s hash, the works\' origins, Trusted Types', () => {
    expect(featuredPageCsp(['https://bob.halugraph.cc', 'https://carol.halugraph.cc'], HASH)).toBe(
      "default-src 'none'; script-src 'sha256-abcDEF0123+/='; style-src 'unsafe-inline'; img-src 'self' data:; " +
        'frame-src https://bob.halugraph.cc https://carol.halugraph.cc; ' +
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'; require-trusted-types-for 'script'; trusted-types 'none'",
    );
  });
  it('frame-src: the distinct origins, development ports kept; none → \'none\'; anything but a plain origin is dropped (no directive injection)', () => {
    const frame = (o: string[]) => /(?:^|; )frame-src ([^;]*)/.exec(featuredPageCsp(o, HASH))![1];
    expect(frame(['http://bob.hlgpub.localhost:4321', 'http://bob.hlgpub.localhost:4321', 'http://ann.hlgpub.localhost:4321'])).toBe('http://bob.hlgpub.localhost:4321 http://ann.hlgpub.localhost:4321');
    expect(frame([])).toBe("'none'");
    const evil = ['https://x.halugraph.cc; script-src *', "https://x.halugraph.cc 'unsafe-inline'", '*', 'https://*.halugraph.cc', 'data:', 'https://x.halugraph.cc/path', 'javascript:alert(1)', 'https://x.halugraph.cc,y', ''];
    expect(frame(evil)).toBe("'none'");
    for (const e of evil) expect(featuredPageCsp([e], HASH).split(';').filter((d) => d.trim().startsWith('script-src'))).toHaveLength(1);
  });
  it('never allows a script without its hash, eval or a wildcard script source', () => {
    const script = featuredPageCsp(['https://bob.halugraph.cc'], HASH)
      .split(';')
      .find((d) => d.trim().startsWith('script-src'))!;
    expect(script).not.toMatch(/unsafe-inline|unsafe-eval|\*|'self'|data:|blob:|https?:/);
    expect(() => featuredPageCsp([], "x' 'unsafe-inline")).toThrow();
    expect(() => featuredPageCsp([], '')).toThrow();
  });
  it('featuredPageHeaders: the page\'s column of the table — never Set-Cookie, X-Robots-Tag, CORS or COEP', () => {
    expect(featuredPageHeaders('https://halugraph.com')).toEqual({
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'cross-origin-resource-policy': 'same-origin',
      'cross-origin-opener-policy': 'same-origin',
      'origin-agent-cluster': '?1',
      'clear-site-data': '"cookies"',
      'permissions-policy': FEATURED_PERMISSIONS_POLICY,
      'referrer-policy': 'strict-origin-when-cross-origin',
      'strict-transport-security': 'max-age=31536000; includeSubDomains',
    });
    expect(FEATURED_PERMISSIONS_POLICY).toBe('browsing-topics=(), join-ad-interest-group=(), run-ad-auction=(), attribution-reporting=(), private-aggregation=(), shared-storage=(), shared-storage-select-url=()');
    expect(featuredPageHeaders('http://hlg.localhost:4321')['strict-transport-security']).toBeUndefined();
    for (const h of ['set-cookie', 'x-robots-tag', 'access-control-allow-origin', 'cross-origin-embedder-policy']) expect(featuredPageHeaders('https://halugraph.com')[h]).toBeUndefined();
  });
  it('featuredImageHeaders: the type from the extension, immutable but never in a CDN, sandboxed, cross-origin (a link preview)', () => {
    for (const [ext, type] of [['png', 'image/png'], ['jpg', 'image/jpeg'], ['webp', 'image/webp']] as const) {
      expect(featuredImageHeaders('https://halugraph.com', ext)).toEqual({
        'content-type': type,
        'content-security-policy': "default-src 'none'; sandbox",
        'cache-control': 'public, max-age=31536000, immutable',
        'cdn-cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'cross-origin-resource-policy': 'cross-origin',
        'referrer-policy': 'strict-origin-when-cross-origin',
        'strict-transport-security': 'max-age=31536000; includeSubDomains',
      });
    }
    expect(FEATURED_IMAGE_CSP).toBe("default-src 'none'; sandbox");
    expect(featuredImageHeaders('http://hlg.localhost:4321', 'png')['strict-transport-security']).toBeUndefined();
  });
  it('sitePageHeaders with the apex origin: frame-ancestors <A> in place of \'none\'; X-Frame-Options: DENY stays', () => {
    const h = sitePageHeaders('https://halugraph.com', { frameAncestors: 'https://halugraph.cc' });
    expect(h['content-security-policy']).toBe(PLAIN_PAGE_CSP.replace("frame-ancestors 'none'", 'frame-ancestors https://halugraph.cc'));
    expect(h['x-frame-options']).toBe('DENY');
    expect(sitePageHeaders('http://hlg.localhost:4321', { frameAncestors: 'http://hlgpub.localhost:4321', cache: 'no-cache' })).toMatchObject({
      'content-security-policy': expect.stringContaining('frame-ancestors http://hlgpub.localhost:4321'),
      'cache-control': 'no-cache',
    });
    // never a source list that is not one plain origin
    for (const bad of ["'self'", 'https://*.halugraph.cc', 'https://halugraph.cc; script-src *', '*']) {
      expect(sitePageHeaders('https://halugraph.com', { frameAncestors: bad })['content-security-policy']).toBe(PLAIN_PAGE_CSP);
    }
  });
});
