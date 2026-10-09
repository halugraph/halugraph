/**
 * Gateway in process (spec §13.11, §13.16 Featured works): the Featured page on the publish domain's apex end to end
 * with the process backend — real workspaces publish builds (`seedBuild`, with share tags and a picture), an
 * administrator pins them through the API, and the apex `hlgpub.localhost:<port>` (`h.apexHost()`, `<A>`) serves the
 * page, its pictures, robots.txt and sitemap.xml.
 *
 * Real workspaces (`the Featured page`): nothing pinned → the apex redirects every path to `public_url`, `www.` too, a
 * trailing dot 301s; a pin → the page with its headers (the executable script's hash, `frame-src`, `Clear-Site-Data`,
 * no cookie, a 304), the picture under `/_/featured/`, robots.txt, sitemap.xml, a stray path → `<A>/`; a republish →
 * `changed` (off the page, `waiting` for the owner) until **Approve** with the build the admin saw (a stale one →
 * 409 `build-changed`), moving never approves, approving the build already approved renews the approval; places in
 * pin order, a text card, Make hero / Move to and the refusals; every takedown unpins in its own write and is audited
 * with its cause — the owner's Unpublish, the trash, an admin's Unpublish, a block, `sites unpublish`, `sites block` —
 * and the last one brings the 302 back, republishing brings nothing back, nor does a stale admin page's Move or
 * Approve (409 `pins-changed`); the graces (an ACL that denies the owner, `publish: false`, a parked login, an
 * orphan) hide a pin at once and keep it, a gateway restart at minute 6 still unpins at minute 10 (`access`, no
 * actor), a condition that clears shows it again; a re-attached orphan re-keys the pin, `sites rebuild-index` right
 * after it keeps the pin; a dashboard rename and a GitHub rename keep it; no grace for `blocked` (a pin restored from
 * an older `featured.json` copy goes at the next sweep) or for a republish after a takedown whose `featured.json`
 * write failed (an injected fault: removed at once, `unpublished`); the opt-out unpins at once — also while the audit
 * log fails — and refuses pins with 409; the artist profile on the page; the last unpin → the 302.
 *
 * A scripted workspace (`cards, the limit and damage`; `wsdToEndpoint` + the kit's fake supervisor, archives made by
 * `siteArchiveBytes`): cards from real archives — a relative picture, an absolute one under `og:url`, one under a
 * foreign `og:url`, an off-site one, one too large, a GIF, an SVG, an APNG — through the admin's card-picture route;
 * a card made lazily after a restart; `publishing.max_featured: 1` refuses a second pin and leaves a hand-written one
 * `over-limit`; a damaged `featured.json` (sites served, the apex 302, the pin routes 503); a damaged site index with
 * pins (the apex 503 `Retry-After: 60`, nothing unpinned).
 *
 * Time: the gateway's clock is the real one plus an offset the tests move (`advance`), so the per-user `publish`
 * bucket (3, then one per 6 min) and the 10-minute grace (`FEATURED_UNPIN_GRACE_MS`) pass without waiting; the
 * featured sweep runs every 300 ms (`featuredSweepIntervalMs`). Every harness checks afterwards that nothing it
 * started is left running.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { AdminFeatured, AdminFeaturedPin, AdminSiteRow, AuditEntry } from '../../shared/cloudApi';
import { FEATURED_REFUSAL_TEXT, artistNameProblem } from '../../shared/featured';
import { runUsersCli } from '../auth/cli';
import { revocationsDir } from '../auth/revoke';
import { publishConfig } from '../config';
import type { FeaturedPin } from '../contracts';
import { checkedFeaturedText } from '../gateway/featuredFile';
import { siteArchiveBytes, startFakeSupervisor, type FakeSupervisor } from '../gateway/serverTestKit';
import { runSitesCli } from '../gateway/sitesCli';
import type { WorkspaceManagerExt } from '../gateway/workspaces';
import type { CloudHarness, HarnessResponse, HarnessSession } from '../testing/harness';
import { createProject, defaultAclYaml, descendantProcesses, eventually, finishedOperation, makeFakeBuilds, PUBLISH_DOMAIN, startCloudHarness, wsdToEndpoint } from '../testing/harness';

/** *(the fault of the "no grace" case)* every `featured.json` write fails while set — the gateway's and the CLI's. */
const faults = vi.hoisted(() => ({ featuredWrite: false }));
vi.mock('../auth/files', async (importOriginal) => {
  const real = await importOriginal<typeof import('../auth/files')>();
  return {
    ...real,
    writeFileAtomic: (file: string, data: string | Uint8Array, o?: Parameters<typeof real.writeFileAtomic>[2]) =>
      faults.featuredWrite && /[\\/]featured\.json$/.test(file) ? Promise.reject(Object.assign(new Error('EIO: i/o error, write (an injected fault)'), { code: 'EIO' })) : real.writeFileAtomic(file, data, o),
  };
});

const skip = process.platform === 'win32';
const MIN = 60_000;
const leftovers = () => descendantProcesses().filter((p) => /halugraph-cloud|halugraph\.js|http-backend/.test(p.args));

/** The real clock plus an offset the test moves (the gateway, its rate buckets, the store and both sweeps read it). */
function offsetClock() {
  let offset = 0;
  return { clock: { now: () => Date.now() + offset }, advance: (ms: number) => void (offset += ms) };
}

/** A succeeded compile `id` of `slug` in the user's plain-dir home: its record and its build folder. */
async function seedBuild(h: { dataDir: string }, userId: number, slug: string, id: string, files: Record<string, string | Uint8Array>, finishedAt: string): Promise<void> {
  const root = path.join(h.dataDir, 'homes', String(userId), 'projects', slug);
  const rec = path.join(root, 'agents', 'compiles', id);
  await fsp.mkdir(rec, { recursive: true });
  await fsp.writeFile(path.join(rec, 'compile.json'), JSON.stringify({ id, graph: 'main', requestedAt: finishedAt, state: 'succeeded', finishedAt }));
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(root, 'agents', 'compiles', 'build', id, name);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, body);
  }
}

/** A PNG chunk. */
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body));
  return Buffer.concat([len, body, crc]);
}

/**
 * A PNG of `width` × `height` that decodes (every row, one colour), padded with a tEXt chunk to about `bytes`;
 * `apng`: an `acTL` chunk before the first `IDAT` (an animated PNG).
 */
function png(width: number, height: number, o: { rgb?: [number, number, number]; bytes?: number; apng?: boolean } = {}): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.alloc(1 + width * 3);
  const [r, g, b] = o.rgb ?? [40, 90, 160];
  for (let x = 0; x < width; x++) row.set([r, g, b], 1 + x * 3);
  const idat = zlib.deflateSync(Buffer.concat(Array.from({ length: height }, () => row)));
  const actl = Buffer.alloc(8);
  actl.writeUInt32BE(2, 0); // two frames
  const parts = [Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), ...(o.apng ? [chunk('acTL', actl)] : []), chunk('IDAT', idat)];
  const head = Buffer.concat(parts);
  const pad = Math.max(0, (o.bytes ?? 0) - head.length - 12 - 12 - 8);
  return Buffer.concat([head, ...(pad > 0 ? [chunk('tEXt', Buffer.concat([Buffer.from('Comment\0', 'latin1'), Buffer.alloc(pad, 0x20)]))] : []), chunk('IEND', Buffer.alloc(0))]);
}

/** A GIF89a of 200 × 200 (one colour). */
function gif(): Buffer {
  const head = Buffer.from('GIF89a', 'latin1');
  const screen = Buffer.from([200, 0, 200, 0, 0x80, 0, 0, 0x22, 0x55, 0x99, 0xff, 0xff, 0xff]);
  const image = Buffer.from([0x2c, 0, 0, 0, 0, 200, 0, 200, 0, 0, 0x02, 0x02, 0x44, 0x01, 0x00, 0x3b]);
  return Buffer.concat([head, screen, image]);
}

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630"><rect width="1200" height="630" fill="#246"/></svg>\n';

/** A build's index.html with the share tags the App node writes (spec §13.16 Card data). */
function indexHtml(o: { heading: string; title?: string; description?: string; image?: string; ogUrl?: string; alt?: string }): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    o.title !== undefined ? `<title>${esc(o.title)}</title>` : '',
    o.title !== undefined ? `<meta property="og:title" content="${esc(o.title)}">` : '',
    o.description !== undefined ? `<meta property="og:description" content="${esc(o.description)}">` : '',
    o.ogUrl !== undefined ? `<meta property="og:url" content="${esc(o.ogUrl)}">` : '',
    o.image !== undefined ? `<meta property="og:image" content="${esc(o.image)}">` : '',
    o.alt !== undefined ? `<meta property="og:image:alt" content="${esc(o.alt)}">` : '',
    `</head><body><h1>${esc(o.heading)}</h1></body></html>`,
    '',
  ].join('\n');
}

/** The first 32 hex of the SHA-256: a site file's manifest ETag, and so its `/_/featured/<h>.<ext>` name. */
const h32 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex').slice(0, 32);
const sha256Source = (text: string) => `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;

/** POST publish and wait for the operation to end → the operation. */
async function publish(s: HarnessSession, slug: string, body: Record<string, unknown>): Promise<any> {
  const r = await s.post(`/_/api/projects/${slug}/publish`, body);
  expect(r.status, r.text.slice(0, 300)).toBe(202);
  return finishedOperation(s, `/_/api/operations/${r.json().operation.id}`);
}

const me = async (s: HarnessSession) => {
  const r = await s.get('/_/api/me');
  expect(r.status, r.text.slice(0, 200)).toBe(200);
  return r.json();
};
const projectOf = async (s: HarnessSession, slug: string) => (await me(s)).projects.find((p: { slug: string }) => p.slug === slug);
const siteOf = async (s: HarnessSession, slug: string) => (await me(s)).publish.sites.find((x: { slug: string }) => x.slug === slug);

/** The addresses of the works on the Featured page, in page order (each item's start control comes first). */
function worksOn(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/href="(http:\/\/[a-z0-9_-]+\.hlgpub\.localhost:\d+\/[a-z0-9-]+\/)"/g)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

/** The page's inline scripts: the executable ones (no `type`, or a JavaScript type) and the JSON-LD blocks. */
function inlineScripts(html: string): { executable: string[]; jsonLd: string[] } {
  const executable: string[] = [];
  const jsonLd: string[] = [];
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\bsrc\s*=/i.test(m[1])) continue;
    const type = /\btype\s*=\s*"([^"]*)"/i.exec(m[1])?.[1]?.toLowerCase();
    if (type === 'application/ld+json') jsonLd.push(m[2]);
    else if (type === undefined || type === '' || type === 'text/javascript' || type === 'module') executable.push(m[2]);
  }
  return { executable, jsonLd };
}

/** `fn()` until `ok` holds → its value; on timeout the error names `what` and the last value seen. */
async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, what: string, timeoutMs = 15_000): Promise<T> {
  let last: T | undefined;
  try {
    return await eventually(async () => {
      last = await fn();
      return ok(last) ? last : undefined;
    }, timeoutMs);
  } catch {
    throw new Error(`${what}: not within ${timeoutMs} ms; last seen ${JSON.stringify(last)}`);
  }
}

/** A CSP directive's sources (empty when absent). */
const directive = (csp: string, name: string) => (csp.split(';').map((d) => d.trim().split(/\s+/)).find((d) => d[0] === name) ?? []).slice(1);

describe.skipIf(skip)('the Featured page (real workspaces, process backend) — cloud mode is Linux-only (spec §13)', () => {
  const ALICE = { id: 4201, login: 'alice' };
  const BOB = { id: 4202, login: 'bob' };
  const CAROL = { id: 4203, login: 'carol' };
  const OPS = { id: 4204, login: 'ops' };
  const B1 = '20261009-100000';
  const B2 = '20261009-110000';
  const B3 = '20261009-120000';
  const time = offsetClock();
  const journal: string[] = [];
  let h: CloudHarness;
  let tmp: string;
  let alice: HarnessSession;
  let bob: HarnessSession;
  let carol: HarnessSession;
  let ops: HarnessSession;
  const ids: Record<string, string> = {};
  const savedHome = process.env.HALUGRAPH_HOME;
  const PIC_SYNTH = png(1200, 630, { rgb: [30, 80, 160] });
  const PIC_BASS = png(1200, 630, { rgb: [160, 60, 30] });
  const SYNTH = { 'index.html': indexHtml({ heading: 'synth one', title: 'Neon <synth> & co', description: 'A synth you play with the mouse.', image: 'assets/card.png', alt: 'A blue keyboard' }), 'assets/card.png': PIC_SYNTH };
  const DRUMS = { 'index.html': indexHtml({ heading: 'drums', title: 'Drum machine', description: 'Sixteen steps.' }) };
  const BASS = { 'index.html': indexHtml({ heading: 'bass', title: 'Bass line', image: 'og.png' }), 'og.png': PIC_BASS };

  const A = () => h.apexOrigin();
  const apex = (p = '/', o: { method?: string; headers?: Record<string, string>; host?: string } = {}): Promise<HarnessResponse> => h.request({ host: o.host ?? h.apexHost(), path: p, method: o.method, headers: o.headers });
  const site = (login: string, p: string): Promise<HarnessResponse> => h.request({ host: h.siteHost(login), path: p });
  const work = (login: string, slug: string) => `${h.siteOrigin(login)}/${slug}/`;
  const audit = async (): Promise<AuditEntry[]> => (await h.gateway.deps.audit.read(undefined, 1000)).entries;
  const featuredLines = async (event: string, target: string) => (await audit()).filter((e) => e.event === event && e.target === target);
  const featuredFile = () => path.join(h.dataDir, 'sites', 'featured.json');
  const readPins = (): FeaturedPin[] => JSON.parse(fs.readFileSync(featuredFile(), 'utf8')).pins;
  const adminSites = async () => {
    const r = await ops.get('/_/api/admin/sites');
    expect(r.status, r.text.slice(0, 300)).toBe(200);
    return r.json() as { sites: AdminSiteRow[]; featured?: AdminFeatured };
  };
  const card = async (): Promise<AdminFeatured> => {
    const f = (await adminSites()).featured;
    expect(f, 'AdminSitesResponse.featured (a gateway with Featured works)').toBeDefined();
    return f!;
  };
  const pinOf = async (login: string, slug: string): Promise<AdminFeaturedPin | undefined> => (await card()).pins.find((p) => p.login === login && p.slug === slug);
  const pinned = async () => (await card()).pins.map((p) => `${p.login}/${p.slug}`);
  const pinPath = (u: { id: number }, projectId: string, what: 'pin' | 'unpin' | 'card-picture') => `/_/api/admin/users/${u.id}/sites/${projectId}/${what}`;
  const pin = (u: { id: number }, projectId: string, body: Record<string, unknown> = {}, as: HarnessSession = ops) => as.post(pinPath(u, projectId, 'pin'), body);
  const unpin = (u: { id: number }, projectId: string) => ops.post(pinPath(u, projectId, 'unpin'), {});
  const sitesCli = async (argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runSitesCli(argv, { loadConfig: async () => h.config, privileges: null, out: (l) => out.push(l), err: (l) => err.push(l), journal: async (l) => void journal.push(l), clock: time.clock });
    return { code, out, err };
  };
  const pinOk = async (u: { id: number }, projectId: string, body: Record<string, unknown> = {}) => {
    const r = await pin(u, projectId, body);
    expect(r.status, r.text.slice(0, 300)).toBe(200);
    return r.json() as { featured: AdminFeatured };
  };

  beforeAll(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg featured ü-'));
    process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
    h = await startCloudHarness({
      users: [ALICE, BOB, CAROL, OPS],
      admins: ['ops'],
      ...(await makeFakeBuilds(tmp)),
      clock: time.clock,
      siteSweepIntervalMs: 300,
      featuredSweepIntervalMs: 300,
      log: (l) => journal.push(l),
    });
    [alice, bob, carol, ops] = [await h.signIn('alice'), await h.signIn('bob'), await h.signIn('carol'), await h.signIn('ops')];
    ids.synth = (await createProject(alice, 'synth')).id;
    ids.drums = (await createProject(bob, 'drums')).id;
    ids.bass = (await createProject(carol, 'bass')).id;
    await seedBuild(h, ALICE.id, 'synth', B1, SYNTH, '2026-10-09T10:00:00.000Z');
    await seedBuild(h, BOB.id, 'drums', B1, DRUMS, '2026-10-09T10:00:00.000Z');
    await seedBuild(h, CAROL.id, 'bass', B1, BASS, '2026-10-09T10:00:00.000Z');
  }, 300_000);

  afterAll(async () => {
    faults.featuredWrite = false;
    await h?.close();
    if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
    else process.env.HALUGRAPH_HOME = savedHome;
    await fsp.rm(tmp, { recursive: true, force: true });
    expect(leftovers()).toEqual([]);
  }, 60_000);

  it('nothing pinned: the apex redirects every path to public_url (www. too), a trailing dot 301s; the admin card says so; no featured.json yet', async () => {
    for (const p of ['/', '/any/path?x=1', '/robots.txt', '/sitemap.xml', `/_/featured/${'a'.repeat(32)}.png`]) {
      const r = await apex(p, { headers: { cookie: 'hlg_session=sent-anyway' } });
      expect([r.status, r.headers.location, r.headers['cache-control']], p).toEqual([302, `${h.url}/`, 'no-store']);
      expect(r.headers['set-cookie'], p).toBeUndefined();
    }
    const www = await apex('/anything', { host: `www.${PUBLISH_DOMAIN}:${h.port}` });
    expect([www.status, www.headers.location]).toEqual([302, `${h.url}/`]);
    const dot = await apex('/x?y=1', { host: `${PUBLISH_DOMAIN}.:${h.port}` });
    expect([dot.status, dot.headers.location]).toEqual([301, `${A()}/x?y=1`]);
    expect(await card()).toEqual({ url: `${A()}/`, max: 50, live: false, storage: 'ok', waiting: 0, pins: [] });
    expect(fs.existsSync(featuredFile())).toBe(false);
    // the owner's dashboard: nothing featured
    expect((await me(alice)).publish.artist).toEqual({ shownName: 'alice', noFeature: false });
  }, 60_000);

  it('a pin: the apex serves the Featured page — its headers, the executable script\'s hash, frame-src, a 304 — the picture, robots.txt, sitemap.xml; a stray path → <A>/', async () => {
    const op = await publish(alice, 'synth', { compile: B1 });
    expect(op, JSON.stringify(op.error)).toMatchObject({ state: 'done', site: { compile: B1 } });
    // a non-admin never pins (the admin routes answer 404)
    expect((await pin(ALICE, ids.synth, {}, alice)).status).toBe(404);
    const res = await pinOk(ALICE, ids.synth);
    expect(res.featured).toMatchObject({ url: `${A()}/`, max: 50, live: true, storage: 'ok', waiting: 0 });
    expect(res.featured.pins).toEqual([
      expect.objectContaining({ position: 1, place: 1, userId: ALICE.id, login: 'alice', projectId: ids.synth, slug: 'synth', url: work('alice', 'synth'), artist: 'alice', title: 'Neon <synth> & co', description: 'A synth you play with the mouse.', hasPicture: true, compile: B1, approvedCompile: B1, pinnedBy: 'ops', state: 'shown' }),
    ]);
    // featured.json: written at the first pin, 0600, the approved build
    const st = fs.statSync(featuredFile());
    expect(st.mode & 0o777).toBe(0o600);
    const [p1] = readPins();
    const live = h.gateway.deps.sites!.ofUser(ALICE.id).sites.find((s) => s.projectId === ids.synth)!;
    expect(p1).toMatchObject({ userId: ALICE.id, projectId: ids.synth, version: live.version, compile: B1, pinnedBy: 'ops' });
    // audited with the actor, the place and the build
    expect(await featuredLines('featured-pin', 'alice/synth')).toEqual([expect.objectContaining({ actor: { id: OPS.id, login: 'ops' }, result: 'ok', reason: `at 1, build ${B1}` })]);

    // the page
    const page = await apex('/', { headers: { cookie: 'hlg_session=sent-anyway; other=1' } });
    expect(page.status, page.text.slice(0, 300)).toBe(200);
    expect(page.headers).toMatchObject({
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'cross-origin-resource-policy': 'same-origin',
      'cross-origin-opener-policy': 'same-origin',
      'origin-agent-cluster': '?1',
      'clear-site-data': '"cookies"',
      'referrer-policy': 'strict-origin-when-cross-origin',
      'permissions-policy': 'browsing-topics=(), join-ad-interest-group=(), run-ad-auction=(), attribution-reporting=(), private-aggregation=(), shared-storage=(), shared-storage-select-url=()',
    });
    expect(page.headers.etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(page.headers.etag).toBe(`"${createHash('sha256').update(page.body).digest('hex').slice(0, 32)}"`);
    for (const never of ['set-cookie', 'x-robots-tag', 'access-control-allow-origin', 'cross-origin-embedder-policy', 'cdn-cache-control']) expect(page.headers[never], never).toBeUndefined();
    const csp = String(page.headers['content-security-policy']);
    expect(directive(csp, 'default-src')).toEqual(["'none'"]);
    expect(directive(csp, 'frame-src')).toEqual([h.siteOrigin('alice')]);
    expect(directive(csp, 'frame-ancestors')).toEqual(["'none'"]);
    expect(directive(csp, 'object-src')).toEqual(["'none'"]);
    expect(directive(csp, 'require-trusted-types-for')).toEqual(["'script'"]);
    // script-src holds exactly the executable inline script's hash — never the JSON-LD block's (workspace text)
    const scripts = inlineScripts(page.text);
    expect(scripts.executable).toHaveLength(1);
    expect(scripts.jsonLd).toHaveLength(1);
    expect(directive(csp, 'script-src')).toEqual(scripts.executable.map(sha256Source));
    expect(directive(csp, 'script-src')).not.toContain(sha256Source(scripts.jsonLd[0]));
    // the work, its texts escaped, the artist with the login, the picture under /_/featured/
    expect(worksOn(page.text)).toEqual([work('alice', 'synth')]);
    expect(page.text).toContain('Neon &lt;synth&gt; &amp; co');
    expect(page.text).not.toContain('Neon <synth>');
    expect(page.text).toContain(`<title>Featured works — ${PUBLISH_DOMAIN}</title>`);
    expect(page.text).toContain(`/_/featured/${h32(PIC_SYNTH)}.png`);
    expect(page.text).toContain(`<link rel="canonical" href="${A()}/">`);
    expect(page.text).toContain(`<meta property="og:image" content="${A()}/_/featured/${h32(PIC_SYNTH)}.png">`);
    // conditional requests (Cloudflare weakens ETags), HEAD, other methods
    for (const tag of [String(page.headers.etag), `W/${page.headers.etag}`]) {
      const again = await apex('/', { headers: { 'if-none-match': tag } });
      expect([again.status, again.headers.etag, again.headers['cache-control']], tag).toEqual([304, page.headers.etag, 'no-cache']);
    }
    const head = await apex('/', { method: 'HEAD' });
    expect([head.status, head.body.length, head.headers['content-security-policy'], head.headers.etag]).toEqual([200, 0, csp, page.headers.etag]);
    expect((await apex('/', { method: 'POST' })).status).toBe(405);
    // any query is the page
    expect((await apex('/?utm_source=x')).headers.etag).toBe(page.headers.etag);

    // the picture: the gateway's own copy of the snapshot, named by its content
    const pic = await apex(`/_/featured/${h32(PIC_SYNTH)}.png`);
    expect(pic.status).toBe(200);
    expect(Buffer.compare(pic.body, PIC_SYNTH)).toBe(0);
    expect(pic.headers).toMatchObject({
      'content-type': 'image/png',
      'cache-control': 'public, max-age=31536000, immutable',
      'cdn-cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; sandbox",
      'cross-origin-resource-policy': 'cross-origin',
      'x-content-type-options': 'nosniff',
      etag: `"${h32(PIC_SYNTH)}"`,
    });
    expect(pic.headers['set-cookie']).toBeUndefined();
    // another extension of the same picture, or a picture not shown → the site 404 page
    for (const p of [`/_/featured/${h32(PIC_SYNTH)}.jpg`, `/_/featured/${h32(PIC_BASS)}.png`, `/_/featured/${h32(PIC_SYNTH).toUpperCase()}.png`, '/_/featured/x.png', '/_/anything']) {
      const r = await apex(p);
      expect([r.status, r.headers['cache-control']], p).toEqual([404, 'no-store']);
    }
    // robots.txt and sitemap.xml, while the page is shown
    const robots = await apex('/robots.txt');
    expect(robots.status).toBe(200);
    expect(robots.headers).toMatchObject({ 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600', 'x-robots-tag': 'noindex, nofollow' });
    expect(robots.text.replace(/\n+$/, '')).toBe(`User-agent: *\nAllow: /\nDisallow: /_/\nAllow: /_/featured/\n\nSitemap: ${A()}/sitemap.xml`);
    const sitemap = await apex('/sitemap.xml');
    expect(sitemap.status).toBe(200);
    expect(sitemap.text).toContain(`<loc>${A()}/</loc>`);
    expect(sitemap.text).toContain(`${A()}/_/featured/${h32(PIC_SYNTH)}.png`);
    // the icons are the public host's
    expect((await apex('/favicon.svg')).status).toBe(200);
    // a mistyped address lands on the page; www. keeps its 302; the trailing dot its 301
    const stray = await apex('/nope/deeper?x=1');
    expect([stray.status, stray.headers.location, stray.headers['cache-control']]).toEqual([302, `${A()}/`, 'no-store']);
    expect((await apex('/', { host: `www.${PUBLISH_DOMAIN}:${h.port}` })).headers.location).toBe(`${h.url}/`);
    expect((await apex('/', { host: `${PUBLISH_DOMAIN}.:${h.port}` })).status).toBe(301);
    // the work itself is unchanged, at its own address
    expect((await site('alice', '/synth/')).text).toBe(SYNTH['index.html']);

    // the owner sees it on the dashboard; the admin page's row too
    expect((await siteOf(alice, 'synth')).featured).toEqual({ url: `${A()}/`, hero: true });
    const row = (await adminSites()).sites.find((s) => s.login === 'alice' && s.slug === 'synth')!;
    expect(row).toMatchObject({ featured: 1, artist: 'alice', title: 'Neon <synth> & co', hasPicture: true });
    expect(row.noFeature).toBeUndefined();
    // the admin's preview of the picture
    const preview = await ops.get(pinPath(ALICE, ids.synth, 'card-picture'));
    expect(preview.status).toBe(200);
    expect(Buffer.compare(preview.body, PIC_SYNTH)).toBe(0);
    expect(preview.headers).toMatchObject({ 'content-type': 'image/png', 'cache-control': 'no-store', 'cross-origin-resource-policy': 'same-origin', 'content-security-policy': "default-src 'none'; sandbox", 'x-content-type-options': 'nosniff' });
    expect((await alice.get(pinPath(ALICE, ids.synth, 'card-picture'))).status).toBe(404);
  }, 180_000);

  it('a republish keeps the pin in place but off the page (changed, waiting) until Approve with the build the admin saw; a stale build → 409; moving never approves', async () => {
    await seedBuild(h, ALICE.id, 'synth', B2, { ...SYNTH, 'index.html': indexHtml({ heading: 'synth two', title: 'Neon synth II', image: 'assets/card.png' }) }, '2026-10-09T11:00:00.000Z');
    time.advance(MIN);
    const op = await publish(alice, 'synth', { compile: B2 });
    expect(op, JSON.stringify(op.error)).toMatchObject({ state: 'done', site: { compile: B2 } });
    // the publish line says it waits (the existing ok line gains the note)
    const ok = (await audit()).find((e) => e.event === 'publish' && e.target?.startsWith('alice/synth') && e.reason?.startsWith(B2));
    expect(ok?.reason).toMatch(/; featured: waits for approval$/);
    // the only pin waits: nothing is shown, for a known reason → the apex redirects
    const r = await apex('/');
    expect([r.status, r.headers.location]).toEqual([302, `${h.url}/`]);
    expect(await card()).toMatchObject({ live: false, waiting: 1, pins: [expect.objectContaining({ slug: 'synth', state: 'changed', compile: B2, approvedCompile: B1 })] });
    expect((await pinOf('alice', 'synth'))!.place).toBeUndefined();
    expect((await siteOf(alice, 'synth')).featured).toEqual({ url: `${A()}/`, waiting: true });
    // moving is allowed in any state and never approves (here: nothing to move, nothing written)
    const before = fs.readFileSync(featuredFile());
    const lines = (await audit()).length;
    expect((await pin(ALICE, ids.synth, { at: 1 })).status).toBe(200);
    expect((await pinOf('alice', 'synth'))!.state).toBe('changed');
    // Approve with the build the page showed before the republish → refused, nothing changes
    const stale = await pin(ALICE, ids.synth, { approve: true, build: B1 });
    expect(stale.status).toBe(409);
    expect(stale.json()).toMatchObject({ code: 'build-changed', hint: FEATURED_REFUSAL_TEXT.buildChanged('alice', 'synth') });
    expect(Buffer.compare(fs.readFileSync(featuredFile()), before)).toBe(0);
    const after = await audit();
    expect(after.slice(0, after.length - lines).filter((e) => e.event.startsWith('featured-'))).toEqual([]);
    // Approve with the live build → shown again, approved by ops
    const approved = await pinOk(ALICE, ids.synth, { approve: true, build: B2 });
    expect(approved.featured).toMatchObject({ live: true, waiting: 0, pins: [expect.objectContaining({ slug: 'synth', state: 'shown', place: 1, approvedCompile: B2, approvedBy: 'ops' })] });
    expect(readPins()[0]).toMatchObject({ compile: B2, approvedBy: 'ops' });
    expect((await featuredLines('featured-pin', 'alice/synth'))[0]).toMatchObject({ result: 'ok', reason: `approved build ${B2}` });
    expect(worksOn((await apex('/')).text)).toEqual([work('alice', 'synth')]);
    expect((await siteOf(alice, 'synth')).featured).toEqual({ url: `${A()}/`, hero: true });
    // approving the build that is already approved re-approves it: a new approvedAt, the same line
    const approvedAt = readPins()[0].approvedAt;
    time.advance(MIN);
    expect((await pin(ALICE, ids.synth, { approve: true, build: B2 })).status).toBe(200);
    expect(await featuredLines('featured-pin', 'alice/synth')).toHaveLength(3);
    expect((await featuredLines('featured-pin', 'alice/synth'))[0]).toMatchObject({ result: 'ok', reason: `approved build ${B2}` });
    expect(readPins()[0]).toMatchObject({ compile: B2, approvedBy: 'ops' });
    expect(Date.parse(readPins()[0].approvedAt!)).toBeGreaterThan(Date.parse(approvedAt!));
  }, 180_000);

  it('places follow the pins: a new pin at 1 is the hero, a work without a picture is a text card; Make hero / Move to; refusals', async () => {
    for (const [s, slug] of [[bob, 'drums'], [carol, 'bass']] as const) {
      const op = await publish(s, slug, { compile: B1 });
      expect(op, JSON.stringify(op.error)).toMatchObject({ state: 'done' });
    }
    expect((await pinOk(BOB, ids.drums)).featured.pins.map((p) => [p.slug, p.position])).toEqual([['synth', 1], ['drums', 2]]);
    const res = await pinOk(CAROL, ids.bass, { at: 1, build: B1 });
    expect(res.featured.pins.map((p) => [p.slug, p.position, p.place])).toEqual([['bass', 1, 1], ['synth', 2, 2], ['drums', 3, 3]]);
    expect(res.featured.pins.find((p) => p.slug === 'drums')).toMatchObject({ hasPicture: false, title: 'Drum machine' });
    expect((await featuredLines('featured-pin', 'carol/bass'))[0]).toMatchObject({ reason: `at 1, build ${B1}` });
    const page = await apex('/');
    expect(worksOn(page.text)).toEqual([work('carol', 'bass'), work('alice', 'synth'), work('bob', 'drums')]);
    expect(new Set(directive(String(page.headers['content-security-policy']), 'frame-src'))).toEqual(new Set([h.siteOrigin('carol'), h.siteOrigin('alice'), h.siteOrigin('bob')]));
    // the hero's picture is the page's link preview; the text card has none
    expect(page.text).toContain(`<meta property="og:image" content="${A()}/_/featured/${h32(PIC_BASS)}.png">`);
    expect((await apex(`/_/featured/${h32(PIC_BASS)}.png`)).status).toBe(200);
    expect((await apex(`/_/featured/${h32(PIC_SYNTH)}.png`)).status).toBe(200);
    expect((await siteOf(carol, 'bass')).featured).toEqual({ url: `${A()}/`, hero: true });
    expect((await siteOf(alice, 'synth')).featured).toEqual({ url: `${A()}/` });
    expect((await siteOf(bob, 'drums')).featured).toEqual({ url: `${A()}/`, textCard: true });

    // Make hero (at 1 alone): moved, audited "<from> → <to>"
    const moved = await pinOk(ALICE, ids.synth, { at: 1 });
    expect(moved.featured.pins.map((p) => p.slug)).toEqual(['synth', 'bass', 'drums']);
    expect((await featuredLines('featured-move', 'alice/synth'))[0]).toMatchObject({ actor: { id: OPS.id, login: 'ops' }, result: 'ok', reason: '2 → 1' });
    // Move to… 3
    expect((await pinOk(CAROL, ids.bass, { at: 3 })).featured.pins.map((p) => p.slug)).toEqual(['synth', 'drums', 'bass']);
    expect((await featuredLines('featured-move', 'carol/bass'))[0]).toMatchObject({ reason: '2 → 3' });
    expect(worksOn((await apex('/')).text)).toEqual([work('alice', 'synth'), work('bob', 'drums'), work('carol', 'bass')]);
    // nothing to do writes nothing
    const lines = (await audit()).length;
    expect((await pin(BOB, ids.drums, {})).status).toBe(200);
    expect((await pin(BOB, ids.drums, { at: 2 })).status).toBe(200);
    expect((await audit()).length).toBe(lines);

    // refusals: bad bodies, positions out of range, a project without a site
    for (const body of [{ at: 0 }, { at: 4 }, { at: 1.5 }, { at: '1' }, { approve: false }, { approve: 'yes' }, { build: 'not-a-compile' }, { pinned: true }]) {
      const r = await pin(BOB, ids.drums, body);
      expect([r.status, r.json().code], JSON.stringify(body)).toEqual([400, 'bad-request']);
    }
    const none = await pin(BOB, 'abcdefabcdef');
    expect([none.status, none.json().code]).toEqual([404, 'not-published']);
    expect((await pinned())).toEqual(['alice/synth', 'bob/drums', 'carol/bass']);
  }, 180_000);

  it('every takedown unpins in its own write and is audited with its cause; republishing brings nothing back; the last one brings the 302 back', async () => {
    const gone = async (login: string, slug: string) => {
      await eventually(async () => ((await pinned()).includes(`${login}/${slug}`) ? undefined : true), 15_000);
      expect(worksOn((await apex('/')).text)).not.toContain(work(login, slug));
    };
    const unpinLine = async (target: string) => eventually(async () => (await featuredLines('featured-unpin', target))[0], 15_000);

    // the owner's Unpublish
    const un = await bob.post(`/_/api/sites/${ids.drums}/unpublish`, {});
    expect(un.status, un.text).toBe(200);
    await gone('bob', 'drums');
    expect(await unpinLine('bob/drums')).toMatchObject({ actor: { id: BOB.id, login: 'bob' }, result: 'ok', reason: 'unpublished' });
    // publishing again does not bring it back
    expect((await publish(bob, 'drums', { compile: B1 })).state).toBe('done');
    expect(await pinned()).not.toContain('bob/drums');
    expect((await siteOf(bob, 'drums')).featured).toBeUndefined();
    // an admin page loaded before the unpublish: its Move ({at} alone) or Approve never pins it again
    for (const body of [{ at: 1 }, { approve: true, build: B1 }]) {
      const stale = await pin(BOB, ids.drums, body);
      expect([stale.status, stale.json().code], JSON.stringify(body)).toEqual([409, 'pins-changed']);
    }
    expect(await pinned()).not.toContain('bob/drums');

    // the trash
    const trash = await carol.post('/_/api/projects/bass/trash', { confirm: 'bass' });
    expect(trash.status, trash.text).toBe(200);
    await gone('carol', 'bass');
    expect(await unpinLine('carol/bass')).toMatchObject({ actor: { id: CAROL.id, login: 'carol' }, reason: 'trashed' });

    // an admin's Unpublish (quarantine)
    await pinOk(BOB, ids.drums);
    const q = await ops.post(`/_/api/admin/users/${BOB.id}/sites/${ids.drums}/unpublish`, { reason: 'test takedown' });
    expect(q.status, q.text).toBe(200);
    await gone('bob', 'drums');
    expect((await featuredLines('featured-unpin', 'bob/drums'))[0]).toMatchObject({ actor: { id: OPS.id, login: 'ops' }, reason: 'quarantined' });

    // Block publishing; the unblock brings no pin back
    expect((await publish(bob, 'drums', { compile: B1 })).state).toBe('done');
    await pinOk(BOB, ids.drums);
    const block = await ops.post(`/_/api/admin/users/${BOB.id}/publishing`, { blocked: true, reason: 'abuse report' });
    expect(block.status, block.text).toBe(200);
    await gone('bob', 'drums');
    expect((await featuredLines('featured-unpin', 'bob/drums'))[0]).toMatchObject({ actor: { id: OPS.id, login: 'ops' }, reason: 'blocked' });
    expect((await ops.post(`/_/api/admin/users/${BOB.id}/publishing`, { blocked: false })).status).toBe(200);
    expect(await pinned()).not.toContain('bob/drums');

    // the host CLI: sites unpublish (quarantined), sites block (blocked) — host-audit records the gateway writes
    const cli = await sitesCli(['unpublish', 'alice', 'synth', '--reason', 'operator test']);
    expect(cli.code, cli.err.join('\n')).toBe(0);
    expect(cli.out.join('\n')).toMatch(/alice\/synth/);
    await gone('alice', 'synth');
    expect(await unpinLine('alice/synth')).toMatchObject({ actor: null, reason: expect.stringMatching(/quarantined$/) });
    time.advance(7 * MIN); // bob's publish bucket
    expect((await publish(bob, 'drums', { compile: B1 })).state).toBe('done');
    await pinOk(BOB, ids.drums);
    const blk = await sitesCli(['block', 'bob', '--reason', 'operator test']);
    expect(blk.code, blk.err.join('\n')).toBe(0);
    await gone('bob', 'drums');
    await eventually(async () => ((await featuredLines('featured-unpin', 'bob/drums')).some((e) => e.actor === null && /blocked$/.test(e.reason ?? '')) ? true : undefined), 15_000);
    expect((await sitesCli(['unblock', 'bob'])).code).toBe(0);

    // nothing pinned any more: the 302 again
    expect(await pinned()).toEqual([]);
    await eventually(async () => ((await apex('/')).status === 302 ? true : undefined), 5_000);
    expect((await apex('/')).headers.location).toBe(`${h.url}/`);
    expect((await card()).live).toBe(false);
  }, 300_000);

  it('graces: an ACL that denies the owner, publish: false, a parked login and an orphan hide a pin at once and keep it; a restart at minute 6 still unpins at minute 10 (access, no actor)', async () => {
    // the works: alice/synth, bob/drums, carol/bass2 (bass is in the trash)
    time.advance(7 * MIN);
    expect((await publish(alice, 'synth', { compile: B2 })).state).toBe('done');
    expect((await publish(bob, 'drums', { compile: B1 })).state).toBe('done');
    ids.bass2 = (await createProject(carol, 'bass2')).id;
    await seedBuild(h, CAROL.id, 'bass2', B1, BASS, '2026-10-09T10:00:00.000Z');
    expect((await publish(carol, 'bass2', { compile: B1 })).state).toBe('done');
    ids.synth = (await projectOf(alice, 'synth')).id;
    await pinOk(ALICE, ids.synth);
    await pinOk(BOB, ids.drums);
    await pinOk(CAROL, ids.bass2);
    expect(worksOn((await apex('/')).text)).toEqual([work('alice', 'synth'), work('bob', 'drums'), work('carol', 'bass2')]);

    // carol out of the ACL, bob publish: false
    await h.writeAcl(['version: 1', 'users:', `  - github: alice`, `    id: ${ALICE.id}`, `  - github: bob`, `    id: ${BOB.id}`, '    publish: false', `  - github: ops`, `    id: ${OPS.id}`, '    role: admin', ''].join('\n'));
    await eventually(async () => {
      const [b, c] = [await pinOf('bob', 'drums'), await pinOf('carol', 'bass2')];
      return b?.state === 'not-allowed' && c?.state === 'access' ? true : undefined;
    }, 30_000);
    expect(worksOn((await apex('/')).text)).toEqual([work('alice', 'synth')]);
    // the sighting is persisted in the pin
    const sightings = await eventually(async () => {
      const pins = readPins();
      const c = pins.find((p) => p.projectId === ids.bass2);
      const b = pins.find((p) => p.projectId === ids.drums);
      return c?.hiddenAs === 'access' && b?.hiddenAs === 'not-allowed' ? { c: c.hiddenSince!, b: b.hiddenSince! } : undefined;
    }, 15_000);
    expect((await pinOf('carol', 'bass2'))!.unpinAt).toBe(new Date(Date.parse(sightings.c) + 10 * MIN).toISOString());

    // minute 6, then a restart: the 10 minutes are not restarted
    time.advance(6 * MIN);
    await h.restartGateway();
    ops = await h.signIn('ops');
    await eventually(async () => ((await pinOf('carol', 'bass2'))?.state === 'access' ? true : undefined), 30_000);
    expect(readPins().find((p) => p.projectId === ids.bass2)).toMatchObject({ hiddenSince: sightings.c, hiddenAs: 'access' });
    // bob may publish again: shown again, the sighting cleared
    await h.writeAcl(['version: 1', 'users:', `  - github: alice`, `    id: ${ALICE.id}`, `  - github: bob`, `    id: ${BOB.id}`, `  - github: ops`, `    id: ${OPS.id}`, '    role: admin', ''].join('\n'));
    await eventually(async () => ((await pinOf('bob', 'drums'))?.state === 'shown' ? true : undefined), 30_000);
    await eventually(async () => (readPins().find((p) => p.projectId === ids.drums)?.hiddenSince === undefined ? true : undefined), 15_000);
    expect(readPins().find((p) => p.projectId === ids.drums)?.hiddenAs).toBeUndefined();
    // minute 10: carol's pin goes, by the sweep (no actor), with the state as its reason
    time.advance(4 * MIN + 30_000);
    await eventually(async () => ((await pinned()).includes('carol/bass2') ? undefined : true), 15_000);
    expect((await featuredLines('featured-unpin', 'carol/bass2'))[0]).toMatchObject({ actor: null, result: 'ok', reason: 'access' });
    // carol back in the ACL: nothing comes back
    await h.writeAcl(defaultAclYaml([ALICE, BOB, CAROL, OPS], ['ops']));
    await eventually(async () => ((await site('carol', '/bass2/')).status === 200 ? true : undefined), 30_000);
    expect(await pinned()).toEqual(['alice/synth', 'bob/drums']);
    carol = await h.signIn('carol');

    // users rebind parks bob's login (login): hidden; his next sign-in gets it back: shown again
    const bobLines = (await featuredLines('featured-unpin', 'bob/drums')).length;
    const io = { out: [] as string[], err: [] as string[] };
    const code = await runUsersCli(['rebind', 'bob', '--yes'], { stdout: (s) => void io.out.push(s), stderr: (s) => void io.err.push(s), loadConfig: async () => h.config, privileges: null, clock: time.clock, env: {} });
    expect(code, io.err.join('')).toBe(0);
    await eventually(async () => ((await card()).pins.find((p) => p.projectId === ids.drums)?.state === 'login' ? true : undefined), 30_000);
    expect(worksOn((await apex('/')).text)).toEqual([work('alice', 'synth')]);
    // the rebind ends the old account's sessions once (the gateway consumes its marker within 5 s): sign in again only
    // after that, or the new session ends too
    await eventually(async () => (fs.existsSync(path.join(revocationsDir(h.dataDir), `${BOB.id}.rebind.json`)) ? undefined : true), 30_000);
    bob = await h.signIn('bob');
    await eventually(async () => ((await pinOf('bob', 'drums'))?.state === 'shown' ? true : undefined), 30_000);
    expect(await featuredLines('featured-unpin', 'bob/drums')).toHaveLength(bobLines); // graced: never unpinned
  }, 300_000);

  it('an orphan hides its pin (project-gone); the re-attach re-keys it; sites rebuild-index right after keeps it; a dashboard rename and a GitHub rename keep it', async () => {
    const homeOf = (id: number) => path.join(h.dataDir, 'homes', String(id), 'projects');
    const aliceLines = (await featuredLines('featured-unpin', 'alice/synth')).length;
    await (h.gateway.deps.workspaces as WorkspaceManagerExt).stopProject(ALICE.id, 'synth').catch(() => undefined);
    await fsp.rename(path.join(homeOf(ALICE.id), 'synth'), path.join(homeOf(ALICE.id), 'synth-away'));
    await eventually(async () => ((await card()).pins.find((p) => p.projectId === ids.synth)?.state === 'project-gone' ? true : undefined), 60_000);
    expect(worksOn((await apex('/')).text)).toEqual([work('bob', 'drums')]);
    expect(readPins().find((p) => p.projectId === ids.synth)?.hiddenAs).toBeDefined();
    // back under its name: a new project id; the site sweep re-attaches the site and the pin follows it, approval kept
    await fsp.rename(path.join(homeOf(ALICE.id), 'synth-away'), path.join(homeOf(ALICE.id), 'synth'));
    const newId = await eventually(async () => {
      const p = await projectOf(alice, 'synth');
      return p && p.id !== ids.synth ? (p.id as string) : undefined;
    }, 60_000);
    await eventually(async () => ((await pinOf('alice', 'synth'))?.projectId === newId && (await pinOf('alice', 'synth'))?.state === 'shown' ? true : undefined), 30_000);
    // the sweep clears the sighting at its next run after the pin is shown again
    const rekeyed = await eventually(async () => {
      const p = readPins().find((x) => x.projectId === newId);
      return p && p.hiddenSince === undefined ? p : undefined;
    }, 15_000);
    expect(rekeyed).toMatchObject({ userId: ALICE.id, compile: B2 });
    expect(rekeyed.hiddenAs).toBeUndefined();
    expect(readPins().some((p) => p.projectId === ids.synth)).toBe(false);
    const oldId = ids.synth;
    ids.synth = newId;
    // a rebuild right after: the manifests still name the old id until the next site sweep — the pin stays
    const siteIds = () => Object.keys(JSON.parse(fs.readFileSync(path.join(h.dataDir, 'sites', 'index.json'), 'utf8')).users[String(ALICE.id)]?.sites ?? {});
    const rebuild = await sitesCli(['rebuild-index', '--apply', '--force']);
    expect(rebuild.code, rebuild.err.join('\n')).toBe(0);
    expect(siteIds()).toEqual([oldId]);
    // the gateway reads the rebuilt index, its site sweep re-attaches the site to the new id (written back), the pin shows
    await until(async () => ({ ids: siteIds(), pin: (await pinOf('alice', 'synth'))?.state, works: worksOn((await apex('/')).text) }), (v) => v.ids.length === 1 && v.ids[0] === newId && v.pin === 'shown' && v.works.includes(work('alice', 'synth')), 'the pin after rebuild-index', 30_000);
    expect(await featuredLines('featured-unpin', 'alice/synth')).toHaveLength(aliceLines); // never unpinned

    // a dashboard rename: the pin follows the project, the address the slug
    const ren = await alice.post('/_/api/projects/synth/rename', { to: 'synth2' });
    expect(ren.status, ren.text).toBe(200);
    await until(async () => ({ works: worksOn((await apex('/')).text), pins: (await card()).pins.map((p) => [p.login, p.slug, p.projectId, p.state]), projects: (await me(alice)).projects.map((p: { slug: string; id: string }) => [p.slug, p.id]) }), (v) => v.works.includes(work('alice', 'synth2')), 'the apex after a dashboard rename');
    expect(await pinOf('alice', 'synth2')).toMatchObject({ projectId: ids.synth, state: 'shown' });
    // a GitHub rename to a login that may publish: the host follows the login (renamed back whatever happens)
    h.github.renameUser(BOB.id, 'bobby');
    try {
      await h.signIn('bobby');
      await eventually(async () => (worksOn((await apex('/')).text).includes(work('bobby', 'drums')) ? true : undefined), 30_000);
      expect(await pinOf('bobby', 'drums')).toMatchObject({ userId: BOB.id, state: 'shown' });
    } finally {
      h.github.renameUser(BOB.id, 'bob');
      bob = await h.signIn('bob');
    }
    await eventually(async () => (worksOn((await apex('/')).text).includes(work('bob', 'drums')) ? true : undefined), 30_000);
  }, 300_000);

  it('no grace: a blocked owner\'s pin restored from an older featured.json is gone at the next sweep; after a takedown whose featured.json write failed, a republish removes the pin at once', async () => {
    // an older copy, taken while bob's work was pinned
    const older = fs.readFileSync(featuredFile());
    expect((await ops.post(`/_/api/admin/users/${BOB.id}/publishing`, { blocked: true, reason: 'abuse report' })).status).toBe(200);
    await eventually(async () => ((await pinned()).includes('bob/drums') ? undefined : true), 15_000);
    const restored = path.join(path.dirname(featuredFile()), '.featured.json.restore');
    fs.writeFileSync(restored, older, { mode: 0o600 });
    fs.renameSync(restored, featuredFile());
    // the sweep sees blocked: removed at its next run, by the sweep, no grace
    await eventually(async () => ((await featuredLines('featured-unpin', 'bob/drums')).some((e) => e.actor === null && e.reason === 'blocked') ? true : undefined), 15_000);
    expect(readPins().some((p) => p.userId === BOB.id)).toBe(false);
    expect((await ops.post(`/_/api/admin/users/${BOB.id}/publishing`, { blocked: false })).status).toBe(200);

    // a takedown whose featured.json write fails goes on (the CLI warns); the gateway hides the pin (not-published) …
    time.advance(7 * MIN);
    expect((await publish(bob, 'drums', { compile: B1 })).state).toBe('done');
    await pinOk(BOB, ids.drums);
    faults.featuredWrite = true;
    let cli: Awaited<ReturnType<typeof sitesCli>>;
    try {
      cli = await sitesCli(['unpublish', 'bob', 'drums', '--reason', 'operator test']);
    } finally {
      faults.featuredWrite = false;
    }
    expect(cli.code, cli.err.join('\n')).toBe(0);
    expect([...cli.out, ...cli.err].join('\n')).toContain('the pin could not be removed from featured.json; the gateway removes it within 10 minutes');
    // (the gateway sees the CLI's write within about a second)
    await eventually(async () => ((await site('bob', '/drums/')).status === 404 ? true : undefined), 10_000);
    await eventually(async () => (readPins().find((p) => p.projectId === ids.drums)?.hiddenAs === 'not-published' ? true : undefined), 15_000);
    expect((await pinOf('bob', 'drums'))!.state).toBe('not-published');
    // … and a republish within the grace (a later publishedAt) removes it at once, as unpublished
    time.advance(7 * MIN);
    expect((await publish(bob, 'drums', { compile: B1 })).state).toBe('done');
    await eventually(async () => ((await pinned()).includes('bob/drums') ? undefined : true), 15_000);
    // (the sweep's line; the CLI's own record of the removal it could not write is drained separately)
    await eventually(async () => ((await featuredLines('featured-unpin', 'bob/drums')).some((e) => e.actor === null && e.reason === 'unpublished') ? true : undefined), 15_000);
    expect(worksOn((await apex('/')).text)).not.toContain(work('bob', 'drums'));
  }, 240_000);

  it('the opt-out unpins at once — also while the audit log fails — and refuses pins with 409; turning it off brings nothing back; the artist profile on the page', async () => {
    time.advance(7 * MIN);
    await pinOk(CAROL, ids.bass2);
    expect(worksOn((await apex('/')).text)).toContain(work('carol', 'bass2'));
    const audit0 = h.gateway.deps.audit.write;
    h.gateway.deps.audit.write = async () => {
      throw new Error('ENOSPC: no space left on device (an injected fault)');
    };
    let r: HarnessResponse;
    try {
      r = await carol.post('/_/api/artist', { noFeature: true });
    } finally {
      h.gateway.deps.audit.write = audit0;
    }
    expect(r.status, r.text).toBe(200);
    expect(r.json().publish.artist).toMatchObject({ shownName: 'carol', noFeature: true });
    expect(await pinned()).not.toContain('carol/bass2');
    expect(worksOn((await apex('/')).text)).not.toContain(work('carol', 'bass2'));
    expect(journal.some((l) => /audit/.test(l) && /artist-updated|featured-unpin/.test(l))).toBe(true);
    // admins cannot pin the works of an owner who opted out
    const refused = await pin(CAROL, ids.bass2);
    expect(refused.status).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'feature-opt-out', hint: FEATURED_REFUSAL_TEXT.optedOut('carol') });
    expect((await adminSites()).sites.find((s) => s.login === 'carol' && s.slug === 'bass2')).toMatchObject({ noFeature: true });
    // turning it off brings nothing back; a pin then works
    const off = await carol.post('/_/api/artist', { noFeature: false });
    expect(off.status, off.text).toBe(200);
    expect((await featuredLines('artist-updated', 'carol'))[0]).toMatchObject({ actor: { id: CAROL.id, login: 'carol' }, result: 'ok', reason: expect.stringContaining('opt-out off') });
    expect(await pinned()).not.toContain('carol/bass2');
    await pinOk(CAROL, ids.bass2);

    // the artist profile: a name and a homepage, shown with the login; a reserved name refused with the rule's sentence
    const bad = await carol.post('/_/api/artist', { artistName: 'Halugraph Team' });
    expect([bad.status, bad.json().code, bad.json().hint]).toEqual([400, 'bad-request', artistNameProblem('Halugraph Team')]);
    const prof = await carol.post('/_/api/artist', { artistName: 'Carol Ink', homepage: 'https://Carol.example/works' });
    expect(prof.status, prof.text).toBe(200);
    expect(prof.json().publish.artist).toEqual({ shownName: 'Carol Ink', artistName: 'Carol Ink', homepage: 'https://carol.example/works', noFeature: false });
    const line = (await featuredLines('artist-updated', 'carol'))[0];
    expect(line.reason).toContain('name "Carol Ink"');
    expect(line.reason).toContain('homepage https://carol.example/works');
    const page = await eventually(async () => {
      const p = await apex('/');
      return p.text.includes('Carol Ink') ? p : undefined;
    }, 5_000);
    expect(page.text).toContain('href="https://carol.example/works"');
    expect(page.text).toMatch(/<a [^>]*href="https:\/\/carol\.example\/works"[^>]*rel="noopener nofollow ugc"|<a [^>]*rel="noopener nofollow ugc"[^>]*href="https:\/\/carol\.example\/works"/);
    expect(page.text).toContain('(carol)');
    expect((await adminSites()).sites.find((s) => s.login === 'carol' && s.slug === 'bass2')?.artist).toBe('Carol Ink');
  }, 180_000);

  it('the last unpin brings the 302 back; an unpin of a work that is not pinned changes nothing', async () => {
    for (const p of (await card()).pins) {
      const r = await unpin({ id: p.userId }, p.projectId);
      expect(r.status, r.text).toBe(200);
      expect((await featuredLines('featured-unpin', `${p.login}/${p.slug}`))[0]).toMatchObject({ actor: { id: OPS.id, login: 'ops' }, reason: 'admin' });
    }
    expect(await pinned()).toEqual([]);
    const r = await apex('/');
    expect([r.status, r.headers.location]).toEqual([302, `${h.url}/`]);
    const lines = (await audit()).length;
    expect((await unpin(ALICE, ids.synth)).status).toBe(200);
    expect((await audit()).length).toBe(lines);
    expect(readPins()).toEqual([]);
  }, 60_000);
});

describe.skipIf(skip)('cards, the limit and damage (a scripted workspace) — cloud mode is Linux-only (spec §13)', () => {
  const ALICE = { id: 4301, login: 'alice' };
  const OPS = { id: 4302, login: 'ops' };
  const KEY = 'k'.repeat(43);
  const time = offsetClock();
  const journal: string[] = [];
  let sup: FakeSupervisor;
  let h: CloudHarness;
  let tmp: string;
  let alice: HarnessSession;
  let ops: HarnessSession;
  const ids: Record<string, string> = {};
  const savedHome = process.env.HALUGRAPH_HOME;
  const PIC = png(1200, 630);
  let n = 0;
  const compileId = () => `20261009-13${String(n++).padStart(2, '0')}00`;
  const apex = (p = '/') => h.request({ host: h.apexHost(), path: p });
  const featuredFile = () => path.join(h.dataDir, 'sites', 'featured.json');
  const indexFile = () => path.join(h.dataDir, 'sites', 'index.json');
  const adminSites = async () => {
    const r = await ops.get('/_/api/admin/sites');
    expect(r.status, r.text.slice(0, 300)).toBe(200);
    return r.json() as { sites: AdminSiteRow[]; featured?: AdminFeatured };
  };
  const pin = (projectId: string, body: Record<string, unknown> = {}) => ops.post(`/_/api/admin/users/${ALICE.id}/sites/${projectId}/pin`, body);

  /** Publish `files` (plus index.html) as `slug` through the scripted supervisor → the compile id. */
  async function publishArchive(slug: string, files: [string, string | Buffer][]): Promise<string> {
    time.advance(7 * MIN); // the publish bucket (3, then one per 6 min)
    const compile = compileId();
    sup.siteArchive = { kind: 'archive', bytes: siteArchiveBytes({ compile, files }) };
    const r = await alice.post(`/_/api/projects/${slug}/publish`, { compile });
    expect(r.status, r.text.slice(0, 300)).toBe(202);
    const op = await finishedOperation(alice, `/_/api/operations/${r.json().operation.id}`);
    expect(op, JSON.stringify(op.error)).toMatchObject({ state: 'done', site: { compile } });
    return compile;
  }
  /** The live build's card: its title once made (the admin page's row), and the card-picture route's answer. */
  async function cardOf(slug: string): Promise<{ title?: string; hasPicture?: true; picture: HarnessResponse }> {
    const row = await eventually(async () => {
      const r = (await adminSites()).sites.find((s) => s.login === 'alice' && s.slug === slug);
      return r?.title !== undefined ? r : undefined;
    }, 15_000);
    return { title: row.title, hasPicture: row.hasPicture, picture: await ops.get(`/_/api/admin/users/${ALICE.id}/sites/${ids[slug]}/card-picture`) };
  }

  beforeAll(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg featured cards ü-'));
    process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
    sup = await startFakeSupervisor(KEY);
    const json = (body: unknown) => (_req: unknown, res: import('node:http').ServerResponse) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    sup.handlers.set('/control/projects', json({ projects: [{ slug: 'synth', running: false }, { slug: 'drums', running: false }] }));
    sup.handlers.set('/control/activity', json({ lastActivityAt: null, projects: [] }));
    sup.handlers.set('/control/usage', json({ projects: [], trashBytes: 0, measuredAt: '2026-10-01T10:00:00.000Z' }));
    h = await startCloudHarness({
      users: [ALICE, OPS],
      admins: ['ops'],
      ...(await makeFakeBuilds(tmp)),
      clock: time.clock,
      siteSweepIntervalMs: 300,
      featuredSweepIntervalMs: 300,
      siteCardConcurrency: 2,
      log: (l) => journal.push(l),
      wrapWsd: wsdToEndpoint({ host: '127.0.0.1', port: sup.port, key: KEY }),
      config: { publish: publishConfig(PUBLISH_DOMAIN, { access: 'everyone', maxFeatured: 1 }) },
    });
    alice = await h.signIn('alice');
    ops = await h.signIn('ops');
    h.gateway.deps.workspaces.start((await h.gateway.deps.users.get(ALICE.id))!);
    await eventually(async () => {
      const projects = (await me(alice)).projects as { slug: string; id: string }[];
      for (const p of projects) ids[p.slug] = p.id;
      return ids.synth && ids.drums ? true : undefined;
    }, 30_000);
  }, 120_000);

  afterAll(async () => {
    await h?.close();
    await sup?.close();
    if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
    else process.env.HALUGRAPH_HOME = savedHome;
    await fsp.rm(tmp, { recursive: true, force: true });
    expect(leftovers()).toEqual([]);
  }, 60_000);

  const OG_URL = (h: CloudHarness) => `${h.siteOrigin('alice')}/synth/`;
  const cases: [string, (h: CloudHarness) => [string, string | Buffer][], 'picture' | 'none'][] = [
    ['a relative picture (no og:url: the App node without an address)', () => [['index.html', indexHtml({ heading: 'x', title: 'Relative', image: 'assets/out/og-image.png' })], ['assets/out/og-image.png', PIC]], 'picture'],
    ['an absolute picture under the page\'s own og:url', (h) => [['index.html', indexHtml({ heading: 'x', title: 'Absolute', ogUrl: OG_URL(h), image: `${OG_URL(h)}assets/card.png` })], ['assets/card.png', PIC]], 'picture'],
    ['an absolute picture under a foreign og:url (the url input): still the snapshot\'s file', () => [['index.html', indexHtml({ heading: 'x', title: 'Foreign', ogUrl: 'https://my-portfolio.example/works/synth/index.html', image: 'https://my-portfolio.example/works/synth/og.png' })], ['og.png', PIC]], 'picture'],
    ['an off-site picture (nothing elsewhere is fetched)', () => [['index.html', indexHtml({ heading: 'x', title: 'Off-site', image: 'https://evil.example/og.png' })], ['og.png', PIC]], 'none'],
    ['a picture over 4 MiB', () => [['index.html', indexHtml({ heading: 'x', title: 'Too large', image: 'og.png' })], ['og.png', png(1200, 630, { bytes: 4 * 1024 * 1024 + 4096 })]], 'none'],
    ['a GIF', () => [['index.html', indexHtml({ heading: 'x', title: 'GIF', image: 'og.gif' })], ['og.gif', gif()]], 'none'],
    ['an SVG (active content)', () => [['index.html', indexHtml({ heading: 'x', title: 'SVG', image: 'og.svg' })], ['og.svg', SVG]], 'none'],
    ['an animated PNG (acTL before IDAT)', () => [['index.html', indexHtml({ heading: 'x', title: 'APNG', image: 'og.png' })], ['og.png', png(1200, 630, { apng: true })]], 'none'],
    ['a picture of 99 px', () => [['index.html', indexHtml({ heading: 'x', title: 'Tiny', image: 'og.png' })], ['og.png', png(99, 99)]], 'none'],
  ];

  it.each(cases)('cards from real archives: %s', async (_name, files, expected) => {
    const archive = files(h);
    await publishArchive('synth', archive);
    const c = await cardOf('synth');
    expect(c.title).toBe(/<title>([^<]*)<\/title>/.exec(String(archive[0][1]))![1]);
    if (expected === 'picture') {
      expect(c.hasPicture).toBe(true);
      expect(c.picture.status).toBe(200);
      expect(c.picture.headers['content-type']).toBe('image/png');
      expect(Buffer.compare(c.picture.body, PIC)).toBe(0);
    } else {
      expect(c.hasPicture).toBeUndefined();
      expect(c.picture.status).toBe(404);
    }
  }, 60_000);

  it('a card is made lazily from a snapshot already on disk (after a restart, nothing remembered)', async () => {
    await publishArchive('synth', [['index.html', indexHtml({ heading: 'x', title: 'Kept ✨', description: 'A work published before.', image: 'og.png' })], ['og.png', PIC]]);
    await h.restartGateway();
    ops = await h.signIn('ops');
    alice = await h.signIn('alice');
    const c = await cardOf('synth');
    expect(c).toMatchObject({ title: 'Kept ✨', hasPicture: true });
    expect(Buffer.compare(c.picture.body, PIC)).toBe(0);
  }, 90_000);

  it('publishing.max_featured: 1 — a second pin is refused (409 too-many-pins), a hand-written one is over-limit and not shown', async () => {
    expect((await pin(ids.synth)).status).toBe(200);
    await publishArchive('drums', [['index.html', indexHtml({ heading: 'drums', title: 'Drums' })]]);
    const second = await pin(ids.drums);
    expect(second.status).toBe(409);
    expect(second.json()).toMatchObject({ code: 'too-many-pins', hint: FEATURED_REFUSAL_TEXT.tooMany(1, 1) });
    // a hand edit puts drums first: synth is past the limit — kept, not shown
    const sites = h.gateway.deps.sites!.ofUser(ALICE.id).sites;
    const at = new Date(time.clock.now()).toISOString();
    const pinFor = (projectId: string): FeaturedPin => {
      const s = sites.find((x) => x.projectId === projectId)!;
      return { userId: ALICE.id, projectId, version: s.version, compile: s.compile, pinnedAt: at, pinnedBy: 'ops' };
    };
    const tmpFile = path.join(path.dirname(featuredFile()), '.featured.json.hand');
    fs.writeFileSync(tmpFile, checkedFeaturedText([pinFor(ids.drums), pinFor(ids.synth)]), { mode: 0o600 });
    fs.renameSync(tmpFile, featuredFile());
    await eventually(async () => {
      const f = (await adminSites()).featured!;
      return f.pins.length === 2 && f.pins[1].state === 'over-limit' ? f : undefined;
    }, 15_000);
    const f = (await adminSites()).featured!;
    expect(f).toMatchObject({ max: 1, live: true, pins: [expect.objectContaining({ slug: 'drums', state: 'shown', place: 1 }), expect.objectContaining({ slug: 'synth', state: 'over-limit' })] });
    const page = await apex('/');
    expect(page.status).toBe(200);
    expect(worksOn(page.text)).toEqual([`${h.siteOrigin('alice')}/drums/`]);
  }, 90_000);

  it('a damaged featured.json: sites are served, the apex redirects, the pin routes answer 503 featured-unavailable; content never quoted', async () => {
    const good = fs.readFileSync(featuredFile());
    const SECRET = 'SECRET-PIN-CONTENT';
    const tmpFile = path.join(path.dirname(featuredFile()), '.featured.json.bad');
    fs.writeFileSync(tmpFile, `{"schema":1,"pins":[{"userId":"${SECRET}"}]}`, { mode: 0o600 });
    fs.renameSync(tmpFile, featuredFile());
    await eventually(async () => ((await adminSites()).featured?.storage === 'damaged' ? true : undefined), 15_000);
    const r = await apex('/');
    expect([r.status, r.headers.location]).toEqual([302, `${h.url}/`]);
    expect((await h.request({ host: h.siteHost('alice'), path: '/synth/' })).status).toBe(200);
    for (const [what, call] of [
      ['pin', () => pin(ids.synth)],
      ['unpin', () => ops.post(`/_/api/admin/users/${ALICE.id}/sites/${ids.synth}/unpin`, {})],
    ] as const) {
      const a = await call();
      expect([a.status, a.json().code], what).toEqual([503, 'featured-unavailable']);
    }
    expect(JSON.stringify(await adminSites())).not.toContain(SECRET);
    expect(journal.join('\n')).not.toContain(SECRET);
    expect(journal.some((l) => l.includes('cloud-featured-damaged'))).toBe(true);
    // restored: the pins are back
    fs.writeFileSync(tmpFile, good, { mode: 0o600 });
    fs.renameSync(tmpFile, featuredFile());
    await eventually(async () => ((await adminSites()).featured?.storage === 'ok' ? true : undefined), 15_000);
    expect((await apex('/')).status).toBe(200);
  }, 60_000);

  it('a damaged site index with pins: the apex answers 503 (Retry-After: 60), nothing is unpinned; repaired, the page is back', async () => {
    const pinsBefore = fs.readFileSync(featuredFile());
    const index = fs.readFileSync(indexFile());
    const tmpFile = path.join(path.dirname(indexFile()), '.index.json.bad');
    fs.writeFileSync(tmpFile, '{"schema":1,"users":', { mode: 0o600 });
    fs.renameSync(tmpFile, indexFile());
    const r = await eventually(async () => {
      const a = await apex('/');
      return a.status === 503 ? a : undefined;
    }, 15_000);
    expect(r.headers).toMatchObject({ 'retry-after': '60', 'cache-control': 'no-store' });
    expect((await adminSites()).featured).toMatchObject({ storage: 'unknown', live: false });
    // several sweeps later the pins are as they were
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(Buffer.compare(fs.readFileSync(featuredFile()), pinsBefore)).toBe(0);
    fs.writeFileSync(tmpFile, index, { mode: 0o600 });
    fs.renameSync(tmpFile, indexFile());
    await eventually(async () => ((await apex('/')).status === 200 ? true : undefined), 15_000);
    expect(Buffer.compare(fs.readFileSync(featuredFile()), pinsBefore)).toBe(0);
  }, 60_000);
});
