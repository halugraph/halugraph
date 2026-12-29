/**
 * *(brands, spec §13.18)* Without `brand:` in cloud.yaml halugraph is byte for byte what it was before brands existed:
 * the SHA-256 of every page, icon, header set and refusal below stands in brandBaseline.json, taken from the code
 * before the first line about brands was written. A test that fails here means a visitor of halugraph.com sees something
 * else: change the file only together with a wanted change of halugraph's own texts, and only the lines it names.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { diskRefusal } from '../../shared/cloudNames';
import { startAuthGateway } from '../auth/testAuthGateway';
import { signupConfig } from '../config';
import { WorkspaceUnavailable } from '../contracts';
import { decideAdmission, type AdmissionLimits, type AdmissionState } from './admission';
import { FIXTURE_WORKS, fixtureView } from '../../../e2e/featuredDemo';
import { featuredPage, featuredRobotsTxt, featuredSitemapXml } from './featuredPage';
import * as pages from './pages';
import { checkPublicRequest } from './policy';
import { buildPublicFiles, FEATURED_ICON_ANSWERS, readOgImages } from './publicFiles';
import { githubNotAvailable } from './respond';
import { ogPng, request, startKit, type Kit } from './serverTestKit';
import { jsonLd, robotsTxt, shareTags, signupMeta, sitemapXml } from './site';

const FILE = path.join(__dirname, 'brandBaseline.json');
const linux = process.platform !== 'win32';
const got: Record<string, string> = {};

const sha = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
/** Adds one digest: of a text, of bytes, or of any value as JSON (its keys in their own order: a header's place counts). */
const note = (name: string, v: unknown) => {
  if (name in got) throw new Error(`twice: ${name}`);
  got[name] = sha(typeof v === 'string' || v instanceof Uint8Array ? v : JSON.stringify(v));
};

const P = 'https://halugraph.com';
const V = '1.2.3-abc1234';
const OG = { url: `${P}/_/og/editor-0123456789abcdef.png`, url2x: `${P}/_/og/editor-fedcba9876543210.png` };
const DOWNLOADS: pages.DownloadsView = {
  release: V,
  windows: { href: `/_/dl/0123456789abcdef/halugraph-${V}-windows-setup.exe`, size: 3_412_345 },
  installSh: `${P}/install.sh`,
  macosPreview: true,
  files: [
    { kind: 'windows-setup', name: `halugraph-${V}-windows-setup.exe`, href: `/_/dl/0123456789abcdef/halugraph-${V}-windows-setup.exe`, size: 3_412_345, sha256: 'a'.repeat(64) },
    { kind: 'install-sh', name: 'install.sh', href: '/install.sh', size: 14_321, sha256: 'b'.repeat(64) },
  ],
};

function pureDigests(): void {
  for (const auth of ['github', 'password'] as const) {
    const ctx = { publicUrl: P, auth, apex: 'https://halugraph.cc' };
    for (const og of [null, { url: OG.url }, OG])
      for (const publish of [false, true])
        for (const signupOpen of [false, true])
          for (const downloads of [null, DOWNLOADS]) {
            const o = { ...ctx, version: V, og, publish, signupOpen, downloads };
            note(`landing ${auth} og=${og === null ? 0 : 'url2x' in og ? 2 : 1} publish=${publish} signup=${signupOpen} downloads=${downloads !== null}`, pages.landingPage(o));
          }
    note(`downloads page ${auth}`, pages.downloadsPage({ ...ctx, version: V, og: OG, downloads: DOWNLOADS }));
    note(`starting ${auth}`, pages.startingPage(ctx));
    for (const reason of ['starting', 'busy', 'full', 'store-full', 'volume-check-failed', 'too-many-projects', 'running-elsewhere', 'failed'] as const)
      note(`unavailable ${reason} ${auth}`, pages.workspaceUnavailablePage(ctx, new WorkspaceUnavailable(reason, 'a message', 15, ['one', 'two']), '/bob/'));
    note(`not found ${auth}`, pages.notFoundPage(ctx));
    note(`preview not found ${auth}`, pages.previewNotFoundPage(ctx));
    note(`asleep ${auth}`, pages.asPreviewPage(ctx, pages.asleepPage(ctx)));
    note(`error ${auth}`, pages.errorPage(ctx, 502, 'A title', 'A message', { 'retry-after': '3' }));
    note(`access removed ${auth}`, pages.accessRemovedPage(ctx));
    note(`preview sign-in ${auth}`, pages.previewSignInPage(ctx, '/x'));
    note(`preview denied ${auth}`, pages.previewDeniedPage(ctx, '/x'));
    note(`hand-off ${auth}`, pages.handoffFramePage(ctx, 'https://x.preview.test/'));
    note(`site not found ${auth}`, pages.siteNotFoundPage(ctx));
    note(`site index ${auth}`, pages.siteIndexPage(ctx, 'bob', ['b', 'a'], { shownName: 'Bob', homepage: 'https://bob.example/' }));
    note(`site error ${auth}`, pages.siteErrorPage(ctx, 503, pages.SITE_PAGE_TEXT.unavailableTitle, pages.SITE_PAGE_TEXT.unavailable));
    for (const signup of [false, true]) note(`robots ${auth} ${signup}`, robotsTxt({ publicUrl: P, auth, signup }));
  }
  note('page texts', { ...pages.PREVIEW_PAGE_TEXT, ...pages.SITE_PAGE_TEXT, indexTitle: pages.SITE_PAGE_TEXT.indexTitle('Bob') });
  for (const ogImageUrl of [null, OG.url]) {
    note(`json-ld ${ogImageUrl !== null}`, jsonLd({ publicUrl: P, version: V, ogImageUrl }));
    note(`sitemap ${ogImageUrl !== null}`, sitemapXml({ publicUrl: P, ogImageUrl }));
    for (const page of ['landing', 'signin', 'signup'] as const) note(`share tags ${page} ${ogImageUrl !== null}`, shareTags({ publicUrl: P, ogImageUrl, page }));
  }
  note('sign-up meta', signupMeta({ open: true, quotaGb: 5 }));
  const f = { publicUrl: P, domain: 'halugraph.cc', apex: 'https://halugraph.cc' };
  for (const n of [1, 3, FIXTURE_WORKS.length]) note(`featured ${n}`, featuredPage(fixtureView(FIXTURE_WORKS.slice(0, n)), f));
  note('featured robots', featuredRobotsTxt(f.apex));
  note('featured sitemap', featuredSitemapXml(f.apex, fixtureView(FIXTURE_WORKS).items));
  for (const [p, a] of [...FEATURED_ICON_ANSWERS, ...buildPublicFiles({ publicUrl: P, auth: 'password', og: null, signup: true }).byPath].map(([p, a], i) => [`${i} ${p}`, a] as const)) {
    note(`file ${p}`, a.body);
    note(`file ${p} headers`, { status: a.status, headers: a.headers });
  }
  // the refusals the gateway words by itself
  const free: AdmissionState = { now: 100_000, active: [], startsInFlight: 0, lastStartAt: null, memoryBytes: 1, memAvailableBytes: 2 ** 40, diskFreeBytes: 2 ** 50 } as AdmissionState;
  const limits: AdmissionLimits = { maxRunningWorkspaces: 1, maxCommittedMemoryGb: 1, minMemAvailableGb: 1, hostMinFreeGb: 1 } as AdmissionLimits;
  const states: Record<string, Partial<AdmissionState>> = {
    ok: {},
    starts: { startsInFlight: 2 },
    running: { active: [{ memoryBytes: 1 }] as AdmissionState['active'] },
    memory: { memoryBytes: 2 ** 40 },
    available: { memAvailableBytes: 1 },
    disk: { diskFreeBytes: 1 },
    rate: { lastStartAt: 99_999 },
  };
  for (const [k, s] of Object.entries(states)) note(`admission ${k}`, decideAdmission({ ...free, ...s }, limits));
  note('wrong origin', checkPublicRequest({ method: 'POST', headers: {}, publicOrigin: P, isApi: true, isPage: false, isAssetUpload: false } as unknown as Parameters<typeof checkPublicRequest>[0]));
  note('host low', diskRefusal({ level: 'ok', usedBytes: 0, quotaBytes: 0, hostLow: true }));
  const e = githubNotAvailable();
  note('no github', [e.status, e.message, e.hint, e.code]);
}

const kits: Kit[] = [];
const dirs: string[] = [];

/** A dashboard build's page of the test's own (the real one may change without a word about brands). */
const dashHtml = `<!doctype html><html lang="en"><head><meta charset="UTF-8" /><title>halugraph</title><link rel="icon" type="image/svg+xml" href="data:image/svg+xml,x" />
<script>window.dash = 1;</script><script type="module" src="./assets/dash.js"></script></head><body></body></html>`;

/** The real pages through a real gateway: status, every header but `date`, and the body. */
async function gatewayDigests(): Promise<void> {
  const ogDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg baseline og-'));
  dirs.push(ogDir);
  await fsp.writeFile(path.join(ogDir, 'editor.png'), ogPng(1200, 630));
  await fsp.writeFile(path.join(ogDir, 'editor@2x.png'), ogPng(2400, 1260));
  const og = await readOgImages(ogDir);
  if ('reason' in og) throw new Error(og.reason);
  const uses: [string, Parameters<typeof startKit>[0]][] = [
    ['github', { ogDir }],
    ['password', { dashHtml, config: { auth: 'password' } }],
    ['sign-up', { dashHtml, ogDir, config: { auth: 'password', signup: signupConfig() } }],
    ['sign-up closed', { dashHtml, config: { auth: 'password', signup: signupConfig({ open: false }) } }],
  ];
  const paths = ['/', '/robots.txt', '/sitemap.xml', '/favicon.ico', '/favicon.svg', '/apple-touch-icon.png', '/apple-touch-icon-precomposed.png', `/_/og/editor-${og.x1.hash}.png`, '/_/og/editor-0000000000000000.png', '/_/signin', '/_/signup', '/_/download', '/_/dl/x', '/_/brand/0123456789abcdef/logo.svg', '/_/nothing', '/skmp/', '/skmp/synth/', '/skmp/none/'];
  for (const [name, o] of uses) {
    const k = await startKit(o);
    kits.push(k);
    for (const p of paths)
      for (const cookie of [undefined, 'skmp-cookie', 'eve-cookie']) {
        const a = await request(k, { path: p, ...(cookie ? { cookie } : {}) });
        const { date: _date, ...headers } = a.headers;
        note(`${name}: ${p} ${cookie ?? 'signed out'}`, { status: a.status, headers, body: sha(a.body) });
      }
    const post = await request(k, { method: 'POST', path: '/_/api/projects', headers: { 'content-type': 'application/json' }, body: '{}' });
    note(`${name}: a POST from elsewhere`, { status: post.status, body: post.text });
    const host = await request(k, { path: '/x', host: 'abcdefghijklmnop.preview.test' });
    note(`${name}: a preview without a sign-in`, { status: host.status, title: /<title>.*?<\/title>/.exec(host.text)?.[0] });
  }
}

async function authDigests(): Promise<void> {
  const gw = await startAuthGateway({ aclText: 'version: 1\nusers:\n  - github: alice\n    role: user\n', users: [{ id: 1, login: 'alice' }, { id: 2, login: 'mallory' }] });
  try {
    const page = async (name: string, res: Response) => {
      const headers = Object.fromEntries([...res.headers].filter(([k]) => k !== 'date' && k !== 'set-cookie'));
      note(`auth ${name}`, JSON.stringify({ status: res.status, headers, body: await res.text() }).replaceAll(gw.publicUrl, P));
    };
    await page('denied', (await gw.signIn('mallory')).res);
    await page('state', await gw.get('/_/auth/callback?code=x&state=y'));
    gw.editAcl('version: 1\nusers: 7\n');
    await gw.deps.acl.reload();
    await page('invalid', (await gw.signIn('alice')).res);
  } finally {
    await gw.close();
  }
}

describe.skipIf(!linux)('(brands) without a brand not a byte changes [cloud mode is Linux-only (spec §13)]', () => {
  beforeAll(async () => {
    pureDigests();
    await gatewayDigests();
    await authDigests();
  }, 120_000);
  afterAll(async () => {
    for (const k of kits) await k.close();
    for (const d of dirs) await fsp.rm(d, { recursive: true, force: true });
  });
  it('every digest is the one taken before brands existed', () => {
    const want = JSON.parse(fs.readFileSync(FILE, 'utf8')) as Record<string, string>;
    expect(Object.keys(got).length).toBeGreaterThan(300);
    expect(got).toEqual(want);
  });
});
