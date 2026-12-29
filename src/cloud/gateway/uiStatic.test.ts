import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { inlineScriptHashes } from './csp';
import type { AgentOffer } from '../../shared/offeredAgents';
import { createStaticFiles, injectAfterCharset, installUiBuilds, injectMetas, isDevRelease, isValidVersion, replaceTitle, rewriteRelativeUrls, takesGzip, type UiBuilds } from './uiStatic';

/** Serve one `/_/ui<rest>` request through `builds.serve` on a throwaway server → status and Cache-Control. */
async function serveOnce(builds: UiBuilds, rest: string): Promise<{ status: number; cacheControl: string | null }> {
  const server = http.createServer((req, res) => {
    void builds.serve(req, res, rest).then((served) => {
      if (!served) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  try {
    const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    await r.arrayBuffer();
    return { status: r.status, cacheControl: r.headers.get('cache-control') };
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

const INDEX = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg%3E" />
    <script>
      // src="./not-an-attribute.js" stays as it is inside a script
      document.documentElement.style.background = '#1f1f1f';
    </script>
    <script type="module" crossorigin src="./assets/index-abc.js"></script>
    <link rel="stylesheet" crossorigin href="./assets/index-def.css">
    <link rel="preload" href="assets/font.woff2">
    <a href="https://example.com/x">x</a><a href="/abs">a</a><a href="#frag">f</a><img src='./img/ü.png'>
  </head>
  <body><div id="root"></div></body>
</html>`;

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('rewriteRelativeUrls', () => {
  it('rewrites relative src / href of tags to the base, never script bodies, absolute or data URLs', () => {
    const out = rewriteRelativeUrls(INDEX, '/_/ui/0.1.0/');
    expect(out).toContain('src="/_/ui/0.1.0/assets/index-abc.js"');
    expect(out).toContain('href="/_/ui/0.1.0/assets/index-def.css"');
    expect(out).toContain('href="/_/ui/0.1.0/assets/font.woff2"');
    expect(out).toContain("src='/_/ui/0.1.0/img/ü.png'");
    expect(out).toContain('href="data:image/svg+xml,%3Csvg%3E"');
    expect(out).toContain('href="https://example.com/x"');
    expect(out).toContain('href="/abs"');
    expect(out).toContain('href="#frag"');
    expect(out).toContain('src="./not-an-attribute.js" stays');
    // the inline script is byte-identical, so its CSP hash is unchanged
    expect(inlineScriptHashes(out)).toEqual(inlineScriptHashes(INDEX));
  });
});

describe('injectMetas', () => {
  it('puts escaped metas right after <head>', () => {
    const out = injectMetas('<html><head><title>t</title></head></html>', [
      ['halugraph-terminal-token', 'a"b<c>'],
      ['halugraph-storage-scope', '1.abc'],
    ]);
    expect(out).toBe('<html><head><meta name="halugraph-terminal-token" content="a&quot;b&lt;c&gt;"><meta name="halugraph-storage-scope" content="1.abc"><title>t</title></head></html>');
  });
});

describe('injectAfterCharset (spec §13.14 The sign-in page: tags right after <meta charset>)', () => {
  const T = '<meta name="x" content="y">';
  it('right after the first <meta charset> of the head, in any case and with any attributes', () => {
    expect(injectAfterCharset('<!doctype html><html><head><meta charset="UTF-8" /><title>t</title></head></html>', T)).toBe(
      `<!doctype html><html><head><meta charset="UTF-8" />${T}<title>t</title></head></html>`,
    );
    expect(injectAfterCharset('<HEAD lang="en">\n  <META data-x=\'a>b\' CharSet=utf-8>\n<meta charset="x"></HEAD>', T)).toBe(`<HEAD lang="en">\n  <META data-x='a>b' CharSet=utf-8>${T}\n<meta charset="x"></HEAD>`);
    expect(injectAfterCharset('<head><meta name="viewport" content="a"><meta\tcharset="utf-8"></head>', T)).toBe(`<head><meta name="viewport" content="a"><meta\tcharset="utf-8">${T}</head>`);
  });
  it('never a charset in a comment, in an attribute value, outside the head or in a script', () => {
    expect(injectAfterCharset('<head><!-- <meta charset="x"> --><meta charset="utf-8"></head>', T)).toBe(`<head><!-- <meta charset="x"> --><meta charset="utf-8">${T}</head>`);
    expect(injectAfterCharset('<head><meta name="d" content="charset=x"><title>t</title></head>', T)).toBe(`<head>${T}<meta name="d" content="charset=x"><title>t</title></head>`);
    expect(injectAfterCharset('<head><title>t</title></head><body><meta charset="utf-8"></body>', T)).toBe(`<head>${T}<title>t</title></head><body><meta charset="utf-8"></body>`);
    expect(injectAfterCharset('<head><script>"<meta charset=x>"</script></head>', T)).toBe(`<head>${T}<script>"<meta charset=x>"</script></head>`);
  });
  it('without a <meta charset>: right after <head …>; without a head: at the start', () => {
    expect(injectAfterCharset('<!doctype html><html><head data-a="1"><title>t</title></head></html>', T)).toBe(`<!doctype html><html><head data-a="1">${T}<title>t</title></head></html>`);
    expect(injectAfterCharset('<p>no head</p>', T)).toBe(`${T}<p>no head</p>`);
    expect(injectAfterCharset('', T)).toBe(T);
    // <header> is not <head>
    expect(injectAfterCharset('<header>x</header>', T)).toBe(`${T}<header>x</header>`);
  });
});

describe('replaceTitle', () => {
  it('replaces the first <title> only, escaped; no title → unchanged', () => {
    expect(replaceTitle('<head><title>dashboard</title></head><svg><title>icon</title></svg>', 'Sign in — halugraph')).toBe('<head><title>Sign in — halugraph</title></head><svg><title>icon</title></svg>');
    expect(replaceTitle('<head><TITLE data-x="1">a\nb</TITLE ></head>', 'a <b> & "c"')).toBe('<head><title>a &lt;b&gt; &amp; &quot;c&quot;</title></head>');
    expect(replaceTitle('<head></head>', 'x')).toBe('<head></head>');
    expect(replaceTitle('<head><titlex>t</titlex></head>', 'x')).toBe('<head><titlex>t</titlex></head>');
  });
});

describe('isValidVersion', () => {
  it.each(['0.1.0', '1.2.3-abc1234', '2.0.0+build.1'])('%s ok', (v) => expect(isValidVersion(v)).toBe(true));
  it.each(['', '.', '..', '../x', 'a/b', 'a\\b', '-x', 'x'.repeat(65), 'ü'])('%j refused', (v) => expect(isValidVersion(v)).toBe(false));
});

describe('installUiBuilds (spec §13.6)', () => {
  let tmp: string;
  let ui: string;
  let data: string;
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg ui ü-'));
    ui = path.join(tmp, 'dist ui');
    data = path.join(tmp, 'data');
    await fs.mkdir(path.join(ui, 'assets'), { recursive: true });
    await fs.writeFile(path.join(ui, 'index.html'), INDEX);
    await fs.writeFile(path.join(ui, 'assets', 'index-abc.js'), 'console.log(1)');
    await fs.writeFile(path.join(ui, 'assets', 'index-def.css'), 'body{}');
  });
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('copies dist/ui into data_dir/ui/<version>/ (not symlinks) and builds the page with the metas', async () => {
    await fs.symlink('/etc/passwd', path.join(ui, 'assets', 'link'));
    const builds = await installUiBuilds({ uiDir: ui, dataDir: data, version: '0.1.0', clock: clock() });
    expect(await fs.readFile(path.join(data, 'ui', '0.1.0', 'assets', 'index-abc.js'), 'utf8')).toBe('console.log(1)');
    await expect(fs.lstat(path.join(data, 'ui', '0.1.0', 'assets', 'link'))).rejects.toThrow();
    const page = await builds.page('0.1.0', { terminalToken: 'T'.repeat(43), storageScope: '42.abcdef012345' });
    expect(page.version).toBe('0.1.0');
    expect(page.html).toContain('<meta name="halugraph-terminal-token" content="TTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTT">');
    expect(page.html).toContain('<meta name="halugraph-storage-scope" content="42.abcdef012345">');
    expect(page.html).toContain('src="/_/ui/0.1.0/assets/index-abc.js"');
    expect(page.scriptHashes).toEqual(inlineScriptHashes(INDEX));
    // (brands) the AIs the site offers, only with a list; nothing offered is an empty one, not "no list"
    const metas = { terminalToken: 'T'.repeat(43), storageScope: '42.abcdef012345' };
    const offered = async (offer: AgentOffer) => /<meta name="halugraph-offered-ais" content="([^"]*)">/.exec((await builds.page('0.1.0', { ...metas, offer })).html)?.[1];
    expect(await offered(['site', 'claude'])).toBe('site claude');
    expect(await offered([])).toBe('');
    expect((await builds.page('0.1.0', { ...metas, offer: null })).html).toBe(page.html);
  });

  it('a workspace of an unknown version gets the current build; keeps the newest 5 versions', async () => {
    const c = clock();
    for (const v of ['0.0.1', '0.0.2', '0.0.3', '0.0.4', '0.0.5', '0.0.6']) {
      await installUiBuilds({ uiDir: ui, dataDir: data, version: v, clock: c });
      c.advance(1000);
    }
    const builds = await installUiBuilds({ uiDir: ui, dataDir: data, version: '0.0.6', clock: c });
    const dirs = (await fs.readdir(path.join(data, 'ui'))).filter((d) => !d.endsWith('.json')).sort();
    expect(dirs).toEqual(['0.0.2', '0.0.3', '0.0.4', '0.0.5', '0.0.6']);
    expect(builds.has('0.0.2')).toBe(true);
    expect(builds.has('0.0.1')).toBe(false);
    expect((await builds.page('0.0.1', { terminalToken: 'x', storageScope: 'y' })).version).toBe('0.0.6');
    expect((await builds.page('../../etc', { terminalToken: 'x', storageScope: 'y' })).version).toBe('0.0.6');
  });

  it('never rewrites a folder it served (immutable caching): another build under the same name keeps the first, logged; a new name gets its own', async () => {
    const logs: string[] = [];
    await installUiBuilds({ uiDir: ui, dataDir: data, version: '0.1.0-abc1234', clock: clock(), log: (l) => logs.push(l) });
    await fs.writeFile(path.join(ui, 'assets', 'index-abc.js'), 'console.log(2)');
    const again = await installUiBuilds({ uiDir: ui, dataDir: data, version: '0.1.0-abc1234', clock: clock(), log: (l) => logs.push(l) });
    expect(await fs.readFile(path.join(data, 'ui', '0.1.0-abc1234', 'assets', 'index-abc.js'), 'utf8')).toBe('console.log(1)');
    expect(again.has('0.1.0-abc1234')).toBe(true);
    expect(logs.some((l) => /0\.1\.0-abc1234.*kept/.test(l))).toBe(true);
    // the next release has its own name and folder; the old one stays for workspaces still running it
    const next = await installUiBuilds({ uiDir: ui, dataDir: data, version: '0.1.0-def5678', clock: clock(), log: (l) => logs.push(l) });
    expect(await fs.readFile(path.join(data, 'ui', '0.1.0-def5678', 'assets', 'index-abc.js'), 'utf8')).toBe('console.log(2)');
    expect(await fs.readFile(path.join(data, 'ui', '0.1.0-abc1234', 'assets', 'index-abc.js'), 'utf8')).toBe('console.log(1)');
    expect(next.has('0.1.0-abc1234')).toBe(true);
  });

  it('a "-dev" release (from the sources) is written again when its build changed, and its files are never cached as immutable (round 4, decision e)', async () => {
    const logs: string[] = [];
    const first = await installUiBuilds({ uiDir: ui, dataDir: data, version: '0.7.0-dev', clock: clock(), log: (l) => logs.push(l) });
    expect(isDevRelease('0.7.0-dev')).toBe(true);
    expect(isDevRelease('0.7.0-abc1234')).toBe(false);
    expect(isDevRelease('0.7.0-nogit')).toBe(false);
    await fs.writeFile(path.join(ui, 'assets', 'index-abc.js'), 'console.log(2)');
    await fs.writeFile(path.join(ui, 'index.html'), INDEX.replace('index-def.css', 'index-new.css'));
    await fs.writeFile(path.join(ui, 'assets', 'index-new.css'), 'p{}');
    const again = await installUiBuilds({ uiDir: ui, dataDir: data, version: '0.7.0-dev', clock: clock(), log: (l) => logs.push(l) });
    expect(await fs.readFile(path.join(data, 'ui', '0.7.0-dev', 'assets', 'index-abc.js'), 'utf8')).toBe('console.log(2)');
    expect((await again.page('0.7.0-dev', { terminalToken: 'x', storageScope: 'y' })).html).toContain('/_/ui/0.7.0-dev/assets/index-new.css');
    expect(logs.some((l) => /0\.7\.0-dev.*rewr/.test(l))).toBe(true);
    // the same build again: nothing to do
    logs.length = 0;
    await installUiBuilds({ uiDir: ui, dataDir: data, version: '0.7.0-dev', clock: clock(), log: (l) => logs.push(l) });
    expect(logs.some((l) => /rewr|installed/.test(l))).toBe(false);
    // served without immutable caching
    const headers = await serveOnce(again, '/0.7.0-dev/assets/index-abc.js');
    expect(headers.status).toBe(200);
    expect(headers.cacheControl).toBe('no-cache');
    void first;
    // a release name with a commit stays immutable
    const rel = await installUiBuilds({ uiDir: ui, dataDir: data, version: '0.7.0-abc1234', clock: clock() });
    expect((await serveOnce(rel, '/0.7.0-abc1234/assets/index-abc.js')).cacheControl).toBe('public, max-age=31536000, immutable');
  });

  it('a folder left half-written (no index.html: a crash before the rename) is written again', async () => {
    await fs.mkdir(path.join(data, 'ui', '0.1.0-abc1234', 'assets'), { recursive: true });
    await fs.writeFile(path.join(data, 'ui', '0.1.0-abc1234', 'assets', 'index-abc.js'), 'partial');
    await installUiBuilds({ uiDir: ui, dataDir: data, version: '0.1.0-abc1234', clock: clock() });
    expect(await fs.readFile(path.join(data, 'ui', '0.1.0-abc1234', 'assets', 'index-abc.js'), 'utf8')).toBe('console.log(1)');
  });

  it('refuses to start without a UI build', async () => {
    await expect(installUiBuilds({ uiDir: path.join(tmp, 'missing'), dataDir: data, version: '0.1.0', clock: clock() })).rejects.toThrow(/index\.html/);
  });
});

describe('static files (/_/ui/<version>/…, /_/dash/…)', () => {
  let tmp: string;
  let server: http.Server;
  let base: string;
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg-static-'));
    await fs.mkdir(path.join(tmp, 'assets', 'sub dir'), { recursive: true });
    await fs.writeFile(path.join(tmp, 'index.html'), '<html></html>');
    await fs.writeFile(path.join(tmp, 'assets', 'a.js'), 'x()');
    await fs.writeFile(path.join(tmp, 'assets', 'sub dir', 'ü.css'), 'b{}');
    await fs.writeFile(path.join(tmp, 'assets', 'w.wasm'), Buffer.from([0, 97, 115, 109]));
    await fs.writeFile(path.join(tmp, '.hidden'), 'secret');
    await fs.symlink(path.join(tmp, 'assets', 'a.js'), path.join(tmp, 'assets', 'link.js'));
    const files = createStaticFiles(tmp);
    server = http.createServer((req, res) => {
      const rest = req.url!.split('?')[0];
      void files.serve(req, res, rest).then((served) => {
        if (!served) {
          res.writeHead(404);
          res.end('nope');
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise((r) => server.close(r));
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('serves files with their type and immutable caching', async () => {
    const r = await fetch(`${base}/assets/a.js`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(r.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(await r.text()).toBe('x()');
    const css = await fetch(`${base}/assets/sub%20dir/%C3%BC.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect((await fetch(`${base}/assets/w.wasm`)).headers.get('content-type')).toBe('application/wasm');
    const head = await fetch(`${base}/assets/a.js`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe('3');
  });

  /** The answer as it is on the wire: `fetch` would unpack it. */
  const raw = (p: string, headers: http.OutgoingHttpHeaders = {}, method = 'GET') =>
    new Promise<{ headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      http
        .request(`${base}${p}`, { headers, method }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c)).on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
        })
        .on('error', reject)
        .end();
    });

  it('text goes out as gzip to who takes it, plain to anybody else', async () => {
    const text = 'const ü = 1;\n'.repeat(500);
    await fs.writeFile(path.join(tmp, 'assets', 'big.js'), text);
    const gzip = { 'accept-encoding': 'br, gzip' };
    const packed = await raw('/assets/big.js', gzip);
    expect(packed.headers).toMatchObject({ 'content-encoding': 'gzip', vary: 'accept-encoding', 'content-type': 'text/javascript; charset=utf-8', 'content-length': String(packed.body.length) });
    expect(packed.body.length).toBeLessThan(500);
    expect(gunzipSync(packed.body).toString()).toBe(text);
    const head = await raw('/assets/big.js', gzip, 'HEAD');
    expect(head.headers['content-length']).toBe(packed.headers['content-length']);
    expect(head.body).toHaveLength(0);
    const plain = await raw('/assets/big.js');
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.headers.vary).toBe('accept-encoding');
    expect(plain.body.toString()).toBe(text);
    // too small, or packed by its format
    expect((await raw('/assets/a.js', gzip)).headers['content-encoding']).toBeUndefined();
    await fs.writeFile(path.join(tmp, 'assets', 'p.png'), Buffer.alloc(5000));
    expect((await raw('/assets/p.png', gzip)).headers['content-encoding']).toBeUndefined();
    // another build under the same name (a -dev release)
    await fs.writeFile(path.join(tmp, 'assets', 'big.js'), `${text}// new`);
    expect(gunzipSync((await raw('/assets/big.js', gzip)).body).toString()).toBe(`${text}// new`);
  });

  it('takesGzip', () => {
    for (const yes of ['gzip', 'deflate, GZIP', 'gzip;q=0.5, br']) expect(takesGzip(yes), yes).toBe(true);
    for (const no of [undefined, '', 'br', 'identity', 'gzip;q=0', 'gzip; q=0.0', 'xgzip']) expect(takesGzip(no), String(no)).toBe(false);
  });

  it.each([
    '/index.html',
    '/.hidden',
    '/assets/link.js',
    '/assets/../index.html',
    '/assets/%2e%2e/index.html',
    '/assets%2fa.js',
    '/assets/a.js%00',
    '/assets/%E0%A4%A',
    '/assets',
    '/assets/',
    '/',
    '/missing.js',
    '//etc/passwd',
  ])('%s → not served', async (p) => {
    const r = await fetch(`${base}${p}`);
    expect(r.status).toBe(404);
  });

  it('only GET and HEAD', async () => {
    const r = await fetch(`${base}/assets/a.js`, { method: 'DELETE' });
    expect(r.status).toBe(405);
  });
});
