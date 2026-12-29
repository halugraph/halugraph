/**
 * *(brands, spec §13.18)* A gateway with the sample pack: its pages wear and speak the brand, its files are served as they must
 * be, and halugraph's name stands only in "Runs on halugraph <version>". (Without a brand: brandBaseline.test.ts.)
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIXTURE_WORKS, fixtureView } from '../../../e2e/featuredDemo';
import type { Brand } from '../../shared/brand';
import { asPageBrand } from '../../shared/pageBrand';
import { startAuthGateway } from '../auth/testAuthGateway';
import { readBrandPack } from '../brandPack';
import { signupConfig } from '../config';
import { WorkspaceUnavailable, type AiConfig, type CloudConfig } from '../contracts';
import { siteBrand } from '../siteBrand';
import { harnessAiConfig } from '../testing/harness';
import { packCopy, SAMPLE_PACK, type PackCopy } from '../testing/samplePack';
import { letterIcons } from './brandIcon';
import { writeTestDownloads } from './downloadsTestKit';
import { featuredPage } from './featuredPage';
import * as pages from './pages';
import { cloudConfig, ogPng, request, startKit, type Kit } from './serverTestKit';
import { NOINDEX, robotsTxt } from './site';

const linux = process.platform !== 'win32';
const PASSWORD: Partial<CloudConfig> = { auth: 'password', signup: signupConfig() };
/** A page without the one place that may name halugraph, and without the addresses of the test hosts and the fixture's works. */
const visible = (html: string) => html.replace(/Runs on halugraph [^<·]*/g, '').replace(/\bhalugraph\.(?:test|cc)\b/g, '');

let brand: Brand;
beforeAll(async () => {
  const r = await readBrandPack(SAMPLE_PACK);
  if (!r.ok) throw new Error(r.problem);
  brand = r.pack.brand;
});

describe('every page of the gateway in the words of a brand', () => {
  it.each(['github', 'password'] as const)('no page names halugraph (auth: %s)', (auth) => {
    const publicUrl = 'https://app.studio.example.org';
    const words = siteBrand({ publicUrl, brand, version: '1.2.3' });
    const ctx = { publicUrl, auth, brand: words, apex: 'https://pages.example.net' };
    const landing = { ...ctx, version: '1.2.3', og: { url: `${publicUrl}/_/og/editor-0123456789abcdef.png` }, publish: true, signupOpen: true, downloads: null };
    const all: Record<string, pages.Page> = {
      landing: pages.landingPage(landing),
      starting: pages.startingPage(ctx),
      'not found': pages.notFoundPage(ctx),
      'preview not found': pages.previewNotFoundPage(ctx),
      asleep: pages.asleepPage(ctx),
      error: pages.errorPage(ctx, 502, 'A title', 'A message'),
      removed: pages.accessRemovedPage(ctx),
      'preview sign-in': pages.previewSignInPage(ctx, '/x'),
      'preview denied': pages.previewDeniedPage(ctx, '/x'),
      'hand-off': pages.handoffFramePage(ctx, 'https://x.preview.test/'),
      'site not found': pages.siteNotFoundPage(ctx),
      'site index': pages.siteIndexPage(ctx, 'bob', ['a']),
      featured: featuredPage(fixtureView(FIXTURE_WORKS), { publicUrl, domain: 'pages.example.net', apex: ctx.apex, brand: words }),
    };
    for (const reason of ['starting', 'busy', 'full', 'store-full', 'volume-check-failed', 'too-many-projects', 'running-elsewhere', 'failed'] as const)
      all[reason] = pages.workspaceUnavailablePage(ctx, new WorkspaceUnavailable(reason, '', 15), '/bob/');
    for (const [name, p] of Object.entries(all)) {
      expect(visible(String(p.body)), name).not.toMatch(/halugraph/i);
      // and none wears halugraph's colours
      expect(String(p.body), name).toContain(`--bg: ${brand.look!.colors.dark!.page}`);
      expect(String(p.body), name).not.toMatch(/#3794ff|#8a7cf0|#1e1e1e/);
    }
    expect(all.busy.body).toContain('Sample Studio is busy');
    expect(robotsTxt({ publicUrl, auth, brand: words })).toMatch(/^# Sample Studio: /);
  });

  it('user data in a page is never taken for our own words', () => {
    const words = siteBrand({ publicUrl: 'https://app.studio.example.org', brand });
    const p = pages.siteIndexPage({ publicUrl: 'https://app.studio.example.org', brand: words }, 'halugraph', ['a halugraph demo'], { shownName: 'halugraph fan' });
    expect(p.body).toContain('halugraph fan');
  });

  it('a text of a pack is escaped where it stands', () => {
    const evil: Brand = { ...brand, texts: { ...brand.texts, 'landing.title': '</title><script>x</script>', 'landing.lede': '<img src=x>', 'landing.lede.ownAgent': '<img src=x>', 'landing.headline': { lead: '<b>', accent: '"&', tail: '' } } };
    const publicUrl = 'https://app.studio.example.org';
    const body = String(pages.landingPage({ publicUrl, auth: 'password', version: '1', og: null, downloads: null, brand: siteBrand({ publicUrl, brand: evil }) }).body);
    expect(body).not.toMatch(/<script>|<img src=x>|<b>/);
    expect(body).toContain('&lt;b&gt;<span class="a">&quot;&amp;</span>');
  });
});

describe('the words about the AI follow what the site offers', () => {
  const publicUrl = 'https://app.studio.example.org';
  const page = (agents: Brand['agents'], ai?: AiConfig) => visible(String(pages.landingPage({ publicUrl, auth: 'password', version: '1', og: null, downloads: null, brand: siteBrand({ publicUrl, brand: { ...brand, texts: {}, agents }, ...(ai ? { ai } : {}) }) }).body));
  const none = harnessAiConfig({ dailyBudgetMicroUsd: 0 });
  it.each<[string, Brand['agents'], AiConfig | undefined, boolean]>([
    ['all, no ai:', null, undefined, true],
    ['the user\'s own', ['claude'], undefined, true],
    ['the site\'s and an own one, no ai:', ['site', 'claude'], undefined, true],
    ['the site\'s, paid', ['site'], harnessAiConfig(), false],
    ['only the site\'s, no ai:', ['site'], undefined, false],
    ['only the site\'s, a budget of 0', ['site'], none, false],
  ])('%s', (_name, agents, ai, own) => {
    const text = page(agents, ai);
    expect(/with your own|Connect your AI agent/.test(text)).toBe(own);
    expect(text).not.toContain('your own an');
  });
});

describe('one mode only', () => {
  it('has no second set of colours and one theme-color without a condition', () => {
    const dark: Brand = { ...brand, look: { ...brand.look!, modes: ['dark'], colors: { dark: brand.look!.colors.dark } } };
    const publicUrl = 'https://app.studio.example.org';
    const body = String(pages.landingPage({ publicUrl, auth: 'password', version: '1', og: null, downloads: null, brand: siteBrand({ publicUrl, brand: dark }) }).body);
    expect(body).toContain('color-scheme: dark;');
    expect(body).toContain('<meta name="color-scheme" content="dark">');
    expect(body.match(/name="theme-color"/g)).toHaveLength(1);
    expect(body).not.toContain('prefers-color-scheme');
  });
});

describe.skipIf(!linux)('a gateway with brand: in its configuration [cloud mode is Linux-only (spec §13)]', () => {
  let k: Kit;
  let copy: PackCopy;
  const font = Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(60, 7)]);
  beforeAll(async () => {
    copy = await packCopy((y) => `${y}\nfont: { family: Sample Sans }\nmotto: x\n`, { 'font.woff2': font, 'editor.png': ogPng(1200, 630) });
    k = await startKit({ config: { ...PASSWORD, brandDir: copy.dir } });
  });
  afterAll(async () => {
    await k?.close();
    await copy?.close();
  });

  it('the landing page: the texts, wordmark, badge and links of the pack, one CSP that also allows its own font', async () => {
    const a = await request(k, { path: '/' });
    expect(a.status).toBe(200);
    expect(a.headers['content-security-policy']).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; font-src 'self'");
    expect(a.headers['x-robots-tag']).toBeUndefined();
    expect(visible(a.text)).not.toMatch(/halugraph/i);
    expect(a.text).toContain('<title>Sample Studio | Build small apps by saying what they do</title>');
    expect(a.text).toContain('<h1>Say it. <span class="a">Shape it.</span> Try it.</h1>');
    expect(a.text).toContain('<p class="sub">Have a CD-Key? <span class="b">Create your account.</span></p>');
    expect(a.text).toMatch(/<a class="badge" href="https:\/\/studio\.example\.org\/beta">Beta<\/a>/);
    expect(a.text).toContain('href="https://www.example.org/privacy"');
    expect(a.text).toMatch(/Runs on halugraph [0-9]/);
    expect(a.text).toContain('studio.example.org keeps no backups');
    // the site pays for no AI: "your own agent"
    expect(a.text).toContain('with your own Claude Code');
    expect(a.text).toContain('<div class="backdrop" aria-hidden="true"></div>');
    // no script but the JSON-LD block, and that one is the brand's
    expect(a.text.match(/<script/g)).toHaveLength(1);
    const ld = JSON.parse(/<script type="application\/ld\+json">(.*?)<\/script>/s.exec(a.text)![1]) as unknown;
    expect(JSON.stringify(ld)).toContain('"name":"Sample Studio"');
  });

  it("the pack's font and logo: from memory, kept for a year, an SVG that can do nothing", async () => {
    const { text } = await request(k, { path: '/' });
    const fontPath = /url\("(\/_\/brand\/[0-9a-f]{16}\/font\.woff2)"\)/.exec(text)![1];
    const logoPath = /<img src="(\/_\/brand\/[0-9a-f]{16}\/logo\.svg)" alt="Sample Studio">/.exec(text)![1];
    const f = await request(k, { path: fontPath });
    expect([f.status, f.headers['content-type'], f.body.equals(font)]).toEqual([200, 'font/woff2', true]);
    const l = await request(k, { path: logoPath });
    expect(l.headers).toMatchObject({
      'content-type': 'image/svg+xml',
      'content-security-policy': "default-src 'none'; sandbox",
      'cache-control': 'public, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
      'x-robots-tag': NOINDEX,
    });
    for (const p of [fontPath.replace(/[0-9a-f]{16}/, '0'.repeat(16)), logoPath.replace('logo.svg', 'brand.yaml'), '/_/brand/', '/_/brand/../brand.yaml']) expect((await request(k, { path: p })).status, p).not.toBe(200);
    expect((await request(k, { method: 'POST', path: logoPath, headers: { origin: k.origin, 'content-type': 'application/json' }, body: '{}' })).status).toBe(405);
  });

  it('the icons are made of the first letter, and the picture is the one of the pack', async () => {
    const { accent, onAccent } = brand.look!.colors.dark!;
    const icons = letterIcons('Sample Studio', { accent, onAccent });
    expect((await request(k, { path: '/favicon.ico' })).body.equals(icons.ico)).toBe(true);
    expect((await request(k, { path: '/favicon.svg' })).body.equals(icons.svg)).toBe(true);
    expect((await request(k, { path: '/apple-touch-icon.png' })).body.equals(icons.touch)).toBe(true);
    const { text } = await request(k, { path: '/' });
    const og = /property="og:image" content="[^"]*(\/_\/og\/editor-[0-9a-f]{16}\.png)"/.exec(text)![1];
    expect((await request(k, { path: og })).status).toBe(200);
    expect(text).toContain('property="og:site_name" content="Sample Studio"');
  });

  it('the sign-in and sign-up pages have the titles and share tags of the brand', async () => {
    const signIn = await request(k, { path: '/_/signin' });
    expect(signIn.text).toContain('<title>Sign in | Sample Studio</title>');
    expect(signIn.text).toContain('property="og:title" content="Sign in to Sample Studio"');
    expect((await request(k, { path: '/_/signup' })).text).toContain('<title>Sign up | Sample Studio</title>');
  });

  it('the editor, the dashboard and the signed-out pages carry the brand before any script of theirs, and the CSP allows their one inline script', async () => {
    for (const [p, cookie] of [['/_/signin', undefined], ['/_/signup', undefined], ['/skmp/', 'skmp-cookie'], ['/_/admin/', 'skmp-cookie'], ['/skmp/synth/', 'skmp-cookie']] as const) {
      const a = await request(k, { path: p, cookie });
      expect(a.status, p).toBe(200);
      const block = asPageBrand(JSON.parse(/<script type="application\/json" id="hlg-brand">(.*?)<\/script>/s.exec(a.text)![1]));
      expect(block, p).toMatchObject({ name: 'Sample Studio', site: 'studio.example.org', aiName: 'Sample AI', logo: expect.stringMatching(/^\/_\/brand\/[0-9a-f]{16}\/logo\.svg$/), look: { fontFamily: 'Sample Sans' } });
      expect(a.text, p).toContain(`:root { background: ${brand.look!.colors.dark!.editor}; }`);
      const inline = [...a.text.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`);
      expect(inline.length, p).toBeGreaterThan(0);
      for (const h of inline) expect(a.headers['content-security-policy'], p).toContain(h);
      const font = /<link rel="preload" href="([^"]+)" as="font"/.exec(a.text)![1];
      expect((await request(k, { path: font })).status).toBe(200);
    }
  });

  it('refusals speak for the brand', async () => {
    const a = await request(k, { method: 'POST', path: '/_/api/projects', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(a.status).toBe(403);
    expect(a.text).toContain('this request must come from a Sample Studio page');
    const p = await request(k, { path: '/x', host: 'abcdefghijklmnop.preview.test' });
    expect(p.text).toContain('<title>Open this preview from Sample Studio</title>');
    expect(visible(p.text)).not.toMatch(/halugraph/i);
  });

  it('what is wrong with the pack is one line each in the log', () => {
    expect(k.logs.filter((l) => l.startsWith('gateway: brand:'))).toEqual(['gateway: brand: motto is not used by this release', expect.stringMatching(/^gateway: brand: icon\.svg is not given/)]);
  });
});

describe.skipIf(!linux)('the start [cloud mode is Linux-only (spec §13)]', () => {
  it('a pack that cannot be used: the gateway does not start, and says why', async () => {
    await expect(startKit({ config: { ...PASSWORD, brandDir: '/nonexistent/brand' } })).rejects.toThrow('the brand /nonexistent/brand cannot be used: there is no such folder');
    const copy = await packCopy((y) => `${y}\nagents: []\n`);
    try {
      await expect(startKit({ config: { ...PASSWORD, brandDir: copy.dir } })).rejects.toThrow('"agents" is empty: name at least one AI, or remove the line to offer all');
    } finally {
      await copy.close();
    }
  });

  it("halugraph's desktop packages are offered only when the pack says so", async () => {
    const root = await packCopy((y) => y.replace('downloads: false', 'downloads: true'));
    const t = await writeTestDownloads(path.join(root.dir, 'downloads'));
    try {
      for (const [brandDir, status] of [[SAMPLE_PACK, 404], [root.dir, 200]] as const) {
        const k = await startKit({ downloadsDir: t.dir, downloadKeys: [t.key.key], config: { ...PASSWORD, brandDir } });
        try {
          expect((await request(k, { path: '/_/download' })).status, brandDir).toBe(status);
          expect((await request(k, { path: '/' })).text.includes('/_/download')).toBe(status === 200);
        } finally {
          await k.close();
        }
      }
    } finally {
      await root.close();
    }
  });

  it('without a picture of its own a brand has none: never the one of the release', async () => {
    const release = await packCopy(undefined, { 'editor.png': ogPng(1200, 630) });
    const k = await startKit({ ogDir: release.dir, config: { ...PASSWORD, brandDir: SAMPLE_PACK } });
    try {
      const { text } = await request(k, { path: '/' });
      expect(text).not.toMatch(/og:image"|class="shot"/);
    } finally {
      await k.close();
      await release.close();
    }
  });
});

describe.skipIf(!linux)('sign-in without GitHub access [cloud mode is Linux-only (spec §13)]', () => {
  it('the refusal page has the words and colours of the brand', async () => {
    const gw = await startAuthGateway({ aclText: 'version: 1\nusers:\n  - github: alice\n    role: user\n', users: [{ id: 2, login: 'mallory' }], config: { brand } });
    try {
      const html = await (await gw.signIn('mallory')).res.text();
      expect(html).toContain('mallory');
      expect(html).toContain('is not on the invitation list of Sample Studio.');
      expect(html).not.toMatch(/halugraph|#3794ff/i);
    } finally {
      await gw.close();
    }
  });
});

describe('siteBrand', () => {
  it('the site is the name of the pack, else the host of public_url; without a pack it is halugraph.com', () => {
    const c = cloudConfig('/x', { publicUrl: 'https://app.studio.example.org' });
    expect(siteBrand(c)).toMatchObject({ site: 'halugraph.com' });
    expect(siteBrand({ ...c, brand })).toMatchObject({ site: 'studio.example.org' });
    expect(siteBrand({ ...c, brand: { ...brand, site: null } }).say('halugraph.com is full')).toBe('app.studio.example.org is full');
  });
});
