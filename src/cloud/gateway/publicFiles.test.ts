/**
 * Spec §13.14 What is public: the public host's files (robots.txt, sitemap.xml, the icons, the og picture) and how the
 * gateway reads the release's link-preview pictures (`editor.png`, `editor@2x.png`) once at start.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildPublicFiles, defaultOgDir, FEATURED_ICON_ANSWERS, FEATURED_ICON_PATHS, OG_FILE, OG_FILE_2X, publicFileFor, PUBLIC_FILE_PATHS, readOgImages, type OgImages, type PublicFiles } from './publicFiles';
import { NOINDEX, ogImagePath, robotsTxt, sitemapXml } from './site';
import { APPLE_TOUCH_ICON_PNG_BASE64, FAVICON_ICO_BASE64, SITE_ICON_SVG } from './siteIconData';
import { ogPng } from './serverTestKit';
import { readDownloads, type Downloads } from './downloads';
import { writeTestDownloads, type TestDownloads } from './downloadsTestKit';

const MIB = 1024 * 1024;
const P = 'https://halugraph.com';
const linuxOnly = process.platform === 'win32';

const PNG1 = ogPng(1200, 630);
const PNG2 = ogPng(2400, 1260);
const sha16 = (b: Buffer) => createHash('sha256').update(b).digest('hex').slice(0, 16);
const H1 = sha16(PNG1);
const H2 = sha16(PNG2);

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg og ü-'));
});
afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

let n = 0;
/** A fresh og folder (its name has a space and a non-ASCII letter) with these files. */
async function ogDir(files: Record<string, Buffer | { link: string } | 'dir'>): Promise<string> {
  const dir = path.join(root, `og ✨ ${n++}`);
  await fs.mkdir(dir);
  for (const [name, v] of Object.entries(files)) {
    const file = path.join(dir, name);
    if (v === 'dir') await fs.mkdir(file);
    else if (Buffer.isBuffer(v)) await fs.writeFile(file, v);
    else await fs.symlink(v.link, file);
  }
  return dir;
}

/** A PNG of `size` bytes: `png`, extended with zeros (a sparse file; the sniffer still sees a PNG). */
async function bigFile(dir: string, name: string, png: Buffer, size: number): Promise<void> {
  await fs.writeFile(path.join(dir, name), png);
  await fs.truncate(path.join(dir, name), size);
}

function images(r: Awaited<ReturnType<typeof readOgImages>>): OgImages {
  if ('reason' in r) throw new Error(`refused: ${r.reason}`);
  return r;
}
function reason(r: Awaited<ReturnType<typeof readOgImages>>): string {
  if (!('reason' in r)) throw new Error('accepted');
  return r.reason;
}

describe('readOgImages (spec §13.14 The editor screenshot: Source)', () => {
  it('the file names', () => {
    expect([OG_FILE, OG_FILE_2X]).toEqual(['editor.png', 'editor@2x.png']);
  });

  it('accepts the pair: the bytes and the first 16 hex digits of each SHA-256', async () => {
    const r = images(await readOgImages(await ogDir({ 'editor.png': PNG1, 'editor@2x.png': PNG2 })));
    expect(r.x1.bytes.equals(PNG1)).toBe(true);
    expect(r.x1.hash).toBe(createHash('sha256').update(PNG1).digest('hex').slice(0, 16));
    expect(r.x1.hash).toMatch(/^[0-9a-f]{16}$/);
    expect(r.x2!.bytes.equals(PNG2)).toBe(true);
    expect(r.x2!.hash).toBe(H2);
    expect(r.x2Problem).toBeUndefined();
  });

  it('accepts 1× alone (and says why there is no 2× picture)', async () => {
    const r = images(await readOgImages(await ogDir({ 'editor.png': PNG1 })));
    expect(r.x1.hash).toBe(H1);
    expect(r.x2).toBeUndefined();
    expect(r.x2Problem).toMatch(/editor@2x\.png is missing/);
  });

  it.skipIf(linuxOnly)('refuses, naming the reason: missing, a symlink, a directory, over 4 MiB, not a PNG, the wrong size, an empty file — symlinks are a POSIX test (cloud mode is Linux-only, spec §13)', async () => {
    const real = await ogDir({ 'editor.png': PNG1 });
    expect(reason(await readOgImages(await ogDir({})))).toMatch(/editor\.png is missing/);
    expect(reason(await readOgImages(await ogDir({ 'editor.png': { link: path.join(real, 'editor.png') } })))).toMatch(/editor\.png is a symbolic link/);
    expect(reason(await readOgImages(await ogDir({ 'editor.png': 'dir' })))).toMatch(/editor\.png is not a regular file/);
    const big = await ogDir({});
    await bigFile(big, 'editor.png', PNG1, 4 * MIB + 1);
    expect(reason(await readOgImages(big))).toMatch(/editor\.png is larger than 4 MiB \(4194305 bytes\)/);
    const exact = await ogDir({});
    await bigFile(exact, 'editor.png', PNG1, 4 * MIB);
    expect(images(await readOgImages(exact)).x1.bytes.length).toBe(4 * MIB);
    expect(reason(await readOgImages(await ogDir({ 'editor.png': Buffer.from('<!doctype html><p>not a picture</p>') })))).toMatch(/editor\.png is not a PNG \(text\/html\)/);
    expect(reason(await readOgImages(await ogDir({ 'editor.png': Buffer.alloc(0) })))).toMatch(/editor\.png is not a PNG/);
    expect(reason(await readOgImages(await ogDir({ 'editor.png': ogPng(1200, 600) })))).toMatch(/editor\.png is 1200 × 600, not 1200 × 630/);
    expect(reason(await readOgImages(await ogDir({ 'editor.png': PNG2 })))).toMatch(/editor\.png is 2400 × 1260, not 1200 × 630/);
  });

  it('a folder that does not exist (spaces, unicode) → the reason names it; a file in its place → likewise', async () => {
    const missing = path.join(root, 'no such ✨ folder');
    expect(reason(await readOgImages(missing))).toBe(`the folder ${missing} does not exist`);
    const file = path.join(root, 'a file ü');
    await fs.writeFile(file, 'x');
    expect(reason(await readOgImages(file))).toBe(`${file} is not a folder`);
  });

  it.skipIf(linuxOnly)('2× is refused and 1× kept: 2400 × 1200, over 8 MiB, a symlink, not a PNG — symlinks are a POSIX test (cloud mode is Linux-only, spec §13)', async () => {
    const other = await ogDir({ 'editor@2x.png': PNG2 });
    const cases: [Record<string, Buffer | { link: string }>, RegExp][] = [
      [{ 'editor@2x.png': ogPng(2400, 1200) }, /editor@2x\.png is 2400 × 1200, not 2400 × 1260/],
      [{ 'editor@2x.png': { link: path.join(other, 'editor@2x.png') } }, /editor@2x\.png is a symbolic link/],
      [{ 'editor@2x.png': Buffer.from('GIF89a') }, /editor@2x\.png is not a PNG \(image\/gif\)/],
    ];
    for (const [files, why] of cases) {
      const r = images(await readOgImages(await ogDir({ 'editor.png': PNG1, ...files })));
      expect(r.x1.hash).toBe(H1);
      expect(r.x2).toBeUndefined();
      expect(r.x2Problem).toMatch(why);
    }
    const big = await ogDir({ 'editor.png': PNG1 });
    await bigFile(big, 'editor@2x.png', PNG2, 8 * MIB + 1);
    const r = images(await readOgImages(big));
    expect(r.x2).toBeUndefined();
    expect(r.x2Problem).toMatch(/editor@2x\.png is larger than 8 MiB/);
  });

  it('2× without 1× → no picture at all', async () => {
    expect(reason(await readOgImages(await ogDir({ 'editor@2x.png': PNG2 })))).toMatch(/editor\.png is missing/);
  });

  it('never throws, whatever the path', async () => {
    for (const p of ['', '\0', path.join(root, 'x\0y')]) await expect(readOgImages(p)).resolves.toHaveProperty('reason');
  });
});

describe('defaultOgDir (no default from the sources: no local file changes a test)', () => {
  it('is <app>/og from the bundle and null from the sources', () => {
    expect(defaultOgDir('/opt/halugraph/releases/0.7.0-abc1234', false)).toBe(path.join('/opt/halugraph/releases/0.7.0-abc1234', 'og'));
    expect(defaultOgDir('/home/me/my halugraph ✨', false)).toBe(path.join('/home/me/my halugraph ✨', 'og'));
    expect(defaultOgDir('/opt/halugraph', true)).toBeNull();
  });
});

describe('publicFileFor (spec §13.14 What is public, Fetch Metadata and routing)', () => {
  const og: OgImages = { x1: { bytes: PNG1, hash: H1 }, x2: { bytes: PNG2, hash: H2 } };
  const files = buildPublicFiles({ publicUrl: P, auth: 'github', og });
  const at = (p: string, f: PublicFiles = files) => {
    const a = publicFileFor(p, f);
    if (!a) throw new Error(`no answer for ${p}`);
    return a;
  };

  it('/robots.txt: the spec\'s text, text/plain, an hour, noindex', () => {
    const a = at('/robots.txt');
    expect(a.status).toBe(200);
    expect(a.body.toString('utf8')).toBe(robotsTxt({ publicUrl: P, auth: 'github' }));
    expect(a.headers).toEqual({
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'public, max-age=3600',
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
      'x-robots-tag': NOINDEX,
    });
    expect(at('/robots.txt', buildPublicFiles({ publicUrl: P, auth: 'password', og })).body.toString('utf8')).toBe(robotsTxt({ publicUrl: P, auth: 'password' }));
  });

  it('/sitemap.xml: the landing page and its picture (absolute), application/xml, an hour, noindex', () => {
    const a = at('/sitemap.xml');
    expect(a.status).toBe(200);
    expect(a.body.toString('utf8')).toBe(sitemapXml({ publicUrl: P, ogImageUrl: `${P}${ogImagePath(H1)}` }));
    expect(a.headers).toEqual({
      'content-type': 'application/xml; charset=utf-8',
      'cache-control': 'public, max-age=3600',
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
      'x-robots-tag': NOINDEX,
    });
  });

  it('the icons: the mark, a day, cross-origin, no x-robots-tag; the SVG under default-src \'none\'', () => {
    const icon = (type: string, extra: Record<string, string> = {}) => ({
      'content-type': type,
      'cache-control': 'public, max-age=86400',
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'cross-origin',
      ...extra,
    });
    const svg = at('/favicon.svg');
    expect([svg.status, svg.body.toString('utf8')]).toEqual([200, SITE_ICON_SVG]);
    expect(svg.headers).toEqual(icon('image/svg+xml', { 'content-security-policy': "default-src 'none'" }));
    const ico = at('/favicon.ico');
    expect(ico.body.equals(Buffer.from(FAVICON_ICO_BASE64, 'base64'))).toBe(true);
    expect(ico.headers).toEqual(icon('image/x-icon'));
    for (const p of ['/apple-touch-icon.png', '/apple-touch-icon-precomposed.png']) {
      const a = at(p);
      expect(a.body.equals(Buffer.from(APPLE_TOUCH_ICON_PNG_BASE64, 'base64')), p).toBe(true);
      expect(a.headers, p).toEqual(icon('image/png'));
    }
  });

  it('the og route: each installed picture by its hash, immutable, cross-origin, no x-robots-tag; another 16-hex name → 302 to the 1× picture, no-store', () => {
    const headers = { 'content-type': 'image/png', 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'cross-origin' };
    const one = at(ogImagePath(H1));
    expect([one.status, one.body.equals(PNG1)]).toEqual([200, true]);
    expect(one.headers).toEqual(headers);
    const two = at(ogImagePath(H2));
    expect([two.status, two.body.equals(PNG2)]).toEqual([200, true]);
    expect(two.headers).toEqual(headers);
    for (const other of ['0000000000000000', 'ffffffffffffffff', H1.split('').reverse().join('')]) {
      const r = at(ogImagePath(other));
      expect(r.status).toBe(302);
      expect(r.body.length).toBe(0);
      expect(r.headers).toEqual({ location: ogImagePath(H1), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    }
  });

  it('1× only: its hash answers, the 2× name of another build redirects', () => {
    const f = buildPublicFiles({ publicUrl: P, auth: 'github', og: { x1: { bytes: PNG1, hash: H1 } } });
    expect(at(ogImagePath(H1), f).status).toBe(200);
    expect(at(ogImagePath(H2), f).headers.location).toBe(ogImagePath(H1));
  });

  it('no picture: the og route is not a public file (the 404 page), the sitemap names no image; the other files stay', () => {
    const f = buildPublicFiles({ publicUrl: P, auth: 'github', og: null });
    expect(publicFileFor(ogImagePath(H1), f)).toBeNull();
    expect(publicFileFor(ogImagePath('0123456789abcdef'), f)).toBeNull();
    expect(at('/sitemap.xml', f).body.toString('utf8')).toBe(sitemapXml({ publicUrl: P, ogImageUrl: null }));
    for (const p of ['/robots.txt', '/favicon.svg', '/favicon.ico', '/apple-touch-icon.png', '/apple-touch-icon-precomposed.png']) expect(publicFileFor(p, f), p).not.toBeNull();
  });

  it('the exact paths only (the caller strips the query); never a near miss', () => {
    expect(PUBLIC_FILE_PATHS).toEqual(['/robots.txt', '/sitemap.xml', '/favicon.svg', '/favicon.ico', '/apple-touch-icon.png', '/apple-touch-icon-precomposed.png']);
    for (const p of [
      '/robots.txt/',
      '/ROBOTS.TXT',
      '/Robots.txt',
      '/robots.txt?x=1',
      '/%72obots.txt',
      '//robots.txt',
      '/robots.txt.',
      '/sitemap.xml/',
      '/favicon.ico/',
      '/Favicon.ico',
      '/_/favicon.ico',
      '/_/og/',
      '/_/og',
      '/_/og/editor-.png',
      '/_/og/editor-../x.png',
      `/_/og/editor-${H1}.png.map`,
      `/_/og/editor-${H1}.png/`,
      `/_/og/editor-${H1}.PNG`,
      `/_/og/editor-${H1.toUpperCase()}.png`,
      `/_/og/editor-${H1}0.png`,
      `/_/og/editor-${H1.slice(1)}.png`,
      `/_/OG/editor-${H1}.png`,
      `/_/og/editor-${H1}.png%00`,
      '',
      'robots.txt',
    ])
      expect(publicFileFor(p, files), JSON.stringify(p)).toBeNull();
  });

  it('a development public URL (http, a port) and a trailing slash give absolute URLs without "//"', () => {
    const f = buildPublicFiles({ publicUrl: 'http://hlg.localhost:4321/', auth: 'github', og });
    expect(at('/robots.txt', f).body.toString('utf8')).toContain('Sitemap: http://hlg.localhost:4321/sitemap.xml\n');
    expect(at('/sitemap.xml', f).body.toString('utf8')).toContain(`<image:loc>http://hlg.localhost:4321/_/og/editor-${H1}.png</image:loc>`);
  });
});

describe('(installers) the downloads as public files (spec §13.14 What is public, Downloads: Answers)', () => {
  const PAGE = { headers: { 'content-type': 'text/html; charset=utf-8', 'x-robots-tag': NOINDEX, 'cache-control': 'no-store' }, body: '<!doctype html><title>Download halugraph</title>' };
  let t: TestDownloads;
  let d: Downloads;
  let files: PublicFiles;
  beforeAll(async () => {
    t = await writeTestDownloads(path.join(root, 'downloads ✨'));
    const r = await readDownloads(t.dir, { keys: [t.key.key] });
    if (!r.ok) throw new Error(r.reason);
    d = r.downloads;
    files = buildPublicFiles({ publicUrl: P, auth: 'github', og: null, downloads: { downloads: d, page: PAGE } });
  });
  const at = (p: string, f: PublicFiles = files) => {
    const a = publicFileFor(p, f);
    if (!a) throw new Error(`no answer for ${p}`);
    return a;
  };

  it('/install.sh: the script as text, inline, nosniff, no-store, noindex', () => {
    const a = at('/install.sh');
    expect([a.status, a.body.equals(t.files[4].bytes)]).toEqual([200, true]);
    expect(a.headers).toEqual({ 'content-type': 'text/plain; charset=utf-8', 'content-disposition': 'inline', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'x-robots-tag': NOINDEX });
  });

  it('the manifest and its signature: their exact bytes, no-store, noindex', () => {
    const m = at('/_/dl/latest.json');
    expect([m.status, m.body.equals(t.manifestBytes)]).toEqual([200, true]);
    expect(m.headers).toEqual({ 'content-type': 'application/json', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'x-robots-tag': NOINDEX });
    const s = at('/_/dl/latest.json.sig');
    expect([s.status, s.body.toString('utf8')]).toEqual([200, t.signature]);
    expect(s.headers).toEqual({ 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': NOINDEX });
  });

  it('each package under /_/dl/<16 hex>/<name>: an attachment by its name, its type, immutable, noindex', () => {
    for (const f of t.files.filter((x) => x.kind !== 'install-sh')) {
      const a = at(`/_/dl/${f.sha256.slice(0, 16)}/${f.name}`);
      expect([f.kind, a.status, a.body.equals(f.bytes)]).toEqual([f.kind, 200, true]);
      expect(a.headers, f.kind).toEqual({
        'content-type': f.kind === 'windows-setup' ? 'application/vnd.microsoft.portable-executable' : 'application/gzip',
        'content-disposition': `attachment; filename="${f.name}"`,
        'x-content-type-options': 'nosniff',
        'cache-control': 'public, max-age=31536000, immutable',
        'x-robots-tag': NOINDEX,
      });
    }
  });

  it('/_/download: the rendered page as given', () => {
    const a = at('/_/download');
    expect([a.status, a.body.toString('utf8')]).toEqual([200, PAGE.body]);
    expect(a.headers).toEqual(PAGE.headers);
  });

  it('any other path under /_/dl/ → 302 /_/download (no-store): an older release\'s file, another hash, install.sh by hash, a near miss', () => {
    const setup = t.files[0];
    for (const p of [
      `/_/dl/0000000000000000/${setup.name}`,
      `/_/dl/${setup.sha256.slice(0, 16)}/halugraph-0.6.0-abc0000-windows-setup.exe`,
      `/_/dl/${t.files[4].sha256.slice(0, 16)}/install.sh`,
      `/_/dl/${setup.sha256.slice(0, 16)}/${setup.name}/`,
      `/_/dl/${setup.sha256.slice(0, 16).toUpperCase()}/${setup.name}`,
      '/_/dl/',
      '/_/dl/latest.json/',
      '/_/dl/../download',
      '/_/dl/x',
    ]) {
      const a = at(p);
      expect([p, a.status, a.body.length]).toEqual([p, 302, 0]);
      expect(a.headers, p).toEqual({ location: '/_/download', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-robots-tag': NOINDEX });
    }
    // not under /_/dl/: not a public file
    for (const p of ['/_/dl', '/_/dlx/a', '/_/download/', '/_/Download', '/install.sh/', '/INSTALL.SH', '/_/install.sh']) expect(publicFileFor(p, files), p).toBeNull();
  });

  it('without downloads: none of these paths is a public file (the 404 page), and the other files stay', () => {
    const none = buildPublicFiles({ publicUrl: P, auth: 'github', og: null });
    for (const p of ['/install.sh', '/_/dl/latest.json', '/_/dl/latest.json.sig', `/_/dl/${t.files[0].sha256.slice(0, 16)}/${t.files[0].name}`, '/_/dl/x', '/_/download']) expect(publicFileFor(p, none), p).toBeNull();
    expect(publicFileFor('/robots.txt', none)).not.toBeNull();
    expect(buildPublicFiles({ publicUrl: P, auth: 'github', og: null, downloads: null }).byPath.has('/install.sh')).toBe(false);
  });
});

describe('(featured) the icons the apex answers (spec §13.16 Serving the apex)', () => {
  it('are the public host\'s answers, byte for byte and header for header — the four icon paths, nothing else', () => {
    expect(FEATURED_ICON_PATHS).toEqual(['/favicon.svg', '/favicon.ico', '/apple-touch-icon.png', '/apple-touch-icon-precomposed.png']);
    expect([...FEATURED_ICON_ANSWERS.keys()]).toEqual([...FEATURED_ICON_PATHS]);
    for (const auth of ['github', 'password'] as const) {
      const files = buildPublicFiles({ publicUrl: P, auth, og: null });
      for (const p of FEATURED_ICON_PATHS) {
        const pub = publicFileFor(p, files)!;
        const apex = FEATURED_ICON_ANSWERS.get(p)!;
        expect(apex.status, p).toBe(200);
        expect(apex.headers, p).toEqual(pub.headers);
        expect(apex.body.equals(pub.body), p).toBe(true);
      }
    }
    expect(FEATURED_ICON_ANSWERS.get('/robots.txt')).toBeUndefined();
    expect(FEATURED_ICON_ANSWERS.get('/sitemap.xml')).toBeUndefined();
  });
  it('a caller cannot change the shared answers (frozen headers)', () => {
    const a = FEATURED_ICON_ANSWERS.get('/favicon.svg')!;
    expect(Object.isFrozen(a.headers)).toBe(true);
    expect(Object.isFrozen(a)).toBe(true);
  });
});
