import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { GatewayDeps, ProjectRecord, PublishConfig, SiteStore, UserProfile } from '../contracts';
import { fakeAcl, fakeGithubApi, memoryAudit, memoryTokens, memoryUserStore, profile } from '../testing/serviceFakes';
import { startGateway, type GatewayHandle } from './server';
import { cloudConfig, cookieSessions, fakeWorkspaces, openWs, request, startKit, type Kit } from './serverTestKit';
import { openSiteStore } from './sites';

const WIN = process.platform === 'win32';
const MiB = 1024 * 1024;
const PUBLISH: PublishConfig = { domain: 'hlgpub.test', access: 'everyone', maxSites: 10, maxSiteBytes: 100 * MiB, maxSiteFiles: 5000 };
const SYNTH = 'aaaaaaaaaaaa';
const DRUMS = 'bbbbbbbbbbbb';

async function put(sites: SiteStore, userId: number, projectId: string, slug: string, files: Record<string, string>, makeDefault = false) {
  const st = await sites.stage(userId, projectId);
  for (const [p, body] of Object.entries(files)) {
    const b = Buffer.from(body);
    await st.add(p, b.length, (async function* () {
      yield b;
    })());
  }
  await st.seal({ slug, compile: '20261001-120000', skipped: 0 });
  return st.commit({ epoch: sites.ofUser(userId).epoch, makeDefault, stillValid: async () => true });
}

describe.skipIf(WIN)('the gateway with publishing on (spec §13.13 Serving) — cloud mode is Linux-only (spec §13)', () => {
  let k: Kit;
  beforeAll(async () => {
    k = await startKit({ config: { publish: PUBLISH } });
    await put(k.gw.deps.sites!, 1, SYNTH, 'synth', { 'index.html': '<p>synth</p>', 'a.js': 'x()' }, true);
    await put(k.gw.deps.sites!, 1, DRUMS, 'drums', { 'index.html': '<p>drums</p>' });
  });
  afterAll(async () => {
    await k.close();
  });
  beforeEach(() => {
    k.rateCalls.length = 0;
    k.rateRefuse.clear();
  });

  it('the landing page says Publish puts an app online (spec §13.14 Texts "how 3")', async () => {
    const r = await request(k, { path: '/' });
    expect(r.status).toBe(200);
    expect(r.text).toContain('the Preview shows it at once, and Publish puts it online for everyone.');
  });

  it('opens the real site store as deps.sites, with data_dir/sites 0700', () => {
    expect(k.gw.deps.sites).toBeDefined();
    expect(fs.statSync(path.join(k.config.dataDir, 'sites')).mode & 0o777).toBe(0o700);
  });

  it('serves <login>.<publish_domain>: the default at /, a project at /<slug>/ — no session read, no Set-Cookie even with cookies, no X-Robots-Tag', async () => {
    const before = k.sessions.calls.get;
    const r = await request(k, { path: '/', host: 'skmp.hlgpub.test', cookie: 'skmp-cookie', headers: { cookie: 'tossed=1' } });
    expect([r.status, r.text]).toEqual([200, '<p>synth</p>']);
    expect(r.headers['set-cookie']).toBeUndefined();
    expect(r.headers['x-robots-tag']).toBeUndefined();
    expect(r.headers['strict-transport-security']).toBe('max-age=31536000');
    expect(r.headers['clear-site-data']).toBe('"cookies"');
    expect((await request(k, { path: '/drums/', host: 'SKMP.hlgpub.test' })).text).toBe('<p>drums</p>');
    expect(k.sessions.calls.get).toBe(before);
    expect(k.rateCalls.map((c) => c[0])).toEqual(['site', 'site-bytes', 'site', 'site-bytes']);
  });

  it('the apex and www. → 302 to the public URL; two labels deep or another port → 421; a trailing dot → 301', async () => {
    for (const host of ['hlgpub.test', 'www.hlgpub.test']) {
      const r = await request(k, { path: '/x', host });
      expect([r.status, r.headers.location, r.headers['x-robots-tag']]).toEqual([302, 'https://halugraph.test/', undefined]);
    }
    for (const host of ['a.skmp.hlgpub.test', 'skmp.hlgpub.test:8443', 'skmp.hlgpub.testx']) expect((await request(k, { path: '/', host })).status, host).toBe(421);
    const d = await request(k, { path: '/drums/?q', host: 'skmp.hlgpub.test.' });
    expect([d.status, d.headers.location]).toEqual([301, 'https://skmp.hlgpub.test/drums/?q']);
  });

  it('site hosts have no WebSocket and no API: an upgrade → 404; /_/api/… is just a path of the site', async () => {
    for (const host of ['skmp.hlgpub.test', 'hlgpub.test']) await expect(openWs(k, { path: '/skmp/synth/ws', host, cookie: 'skmp-cookie' })).rejects.toMatchObject({ status: 404 });
    expect((await request(k, { path: '/_/api/me', host: 'skmp.hlgpub.test', cookie: 'skmp-cookie' })).status).toBe(404);
    expect((await request(k, { path: '/_/health', host: 'skmp.hlgpub.test' })).status).toBe(404);
  });

  it('a change by the host CLI (another store on the same folder) is seen within 1 s', async () => {
    const cli = await openSiteStore({ dataDir: k.config.dataDir, clock: { now: () => Date.now() }, create: false, refreshMs: 0 });
    try {
      expect((await request(k, { path: '/drums/', host: 'skmp.hlgpub.test' })).status).toBe(200);
      const began = performance.now();
      await cli.unpublish(1, DRUMS, 'cli', { by: 'host', reason: 'test' });
      for (;;) {
        const r = await request(k, { path: '/drums/', host: 'skmp.hlgpub.test' });
        if (r.status === 404) break;
        expect(performance.now() - began).toBeLessThan(2500);
        await new Promise((x) => setTimeout(x, 25));
      }
    } finally {
      await cli.close();
    }
  });
});

describe.skipIf(WIN)('the gateway with publishing off (spec §13.13 Off unless configured) — cloud mode is Linux-only (spec §13)', () => {
  it('no store, no sites/ folder; any host under a publish domain is 421', async () => {
    const k = await startKit();
    try {
      expect(k.gw.deps.sites).toBeUndefined();
      expect(fs.existsSync(path.join(k.config.dataDir, 'sites'))).toBe(false);
      // the landing page does not promise Publish
      const landing = await request(k, { path: '/' });
      expect(landing.status).toBe(200);
      expect(landing.text).toContain('the Preview shows it at once.</li>');
      expect(landing.text).not.toMatch(/Publish/);
      for (const host of ['skmp.hlgpub.test', 'hlgpub.test']) expect((await request(k, { path: '/', host })).status).toBe(421);
    } finally {
      await k.close();
    }
  });
});

describe.skipIf(WIN)('the site store\'s background sweep (spec §13.13 Cleanup) — cloud mode is Linux-only (spec §13)', () => {
  let dir: string;
  let gw: GatewayHandle | null = null;
  afterEach(async () => {
    await gw?.close();
    gw = null;
    await fsp.rm(dir, { recursive: true, force: true });
  });

  async function start(users: ReturnType<typeof memoryUserStore>, audit = memoryAudit()) {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg gw sweep ü-'));
    const config = cloudConfig(path.join(dir, 'data'), { publish: PUBLISH });
    const deps: Partial<GatewayDeps> = {
      acl: fakeAcl(config),
      users,
      sessions: cookieSessions(),
      tokens: memoryTokens(),
      github: fakeGithubApi(),
      audit,
      rate: { take: () => ({ ok: true }) },
      wsd: {} as GatewayDeps['wsd'],
      workspaces: fakeWorkspaces(),
      operations: {} as GatewayDeps['operations'],
    };
    gw = await startGateway({ config, secrets: { githubClientSecret: 's', sessionKey: new Uint8Array(32) }, deps, modules: [], uiDir: null, dashboardDir: null, ogDir: null, log: () => undefined, siteSweepIntervalMs: 40 });
    return { gw, audit, host: new URL(gw.url).host, port: gw.port };
  }

  /** GET with any Host header (fetch cannot set one). */
  const get = (port: number, target: string, host: string) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: target, headers: { host }, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode!, text: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      req.end();
    });
  const health = async (port: number, host: string) => {
    const began = performance.now();
    const r = await get(port, '/_/health', host);
    return { status: r.status, ms: performance.now() - began };
  };

  it('runs in the background: a sweep that hangs never delays /_/health or serving', async () => {
    const proj = (id: string, slug: string): ProjectRecord => ({ id, slug, previewId: 'abcdefghijklmnop', createdAt: '' });
    const users = memoryUserStore([profile(1, 'skmp', 1, [proj(SYNTH, 'synth')])]);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let listed = 0;
    let hang = false;
    const list = users.list.bind(users);
    users.list = async () => {
      // the start's profile check lists too: only the sweeps after it hang
      if (hang) {
        listed++;
        await gate;
      }
      return list();
    };
    // serving has its own login index (the real store's loginIndex never lists)
    users.loginIndex = async () => ({ byLogin: new Map([...users.profiles.values()].map((p) => [p.login, p])), maybeDamaged: new Set<string>() });
    const s = await start(users);
    hang = true;
    await put(s.gw.deps.sites!, 1, SYNTH, 'synth', { 'index.html': '<p>synth</p>' }, true);
    for (let i = 0; listed === 0 && i < 200; i++) await new Promise((r) => setTimeout(r, 10));
    expect(listed).toBeGreaterThan(0);
    const h = await health(s.port, s.host);
    expect(h.status).toBe(200);
    expect(h.ms).toBeLessThan(1000);
    expect((await get(s.port, '/', 'skmp.hlgpub.test')).text).toBe('<p>synth</p>');
    release();
  });

  it('audits what a sweep finds: an orphan, a re-attachment, a host change (auditLater: a failed write goes to the journal)', async () => {
    const proj = (id: string, slug: string): ProjectRecord => ({ id, slug, previewId: 'abcdefghijklmnop', createdAt: '' });
    const users = memoryUserStore([profile(1, 'skmp', 1, [proj(SYNTH, 'synth'), proj(DRUMS, 'drums')])]);
    const s = await start(users);
    await put(s.gw.deps.sites!, 1, SYNTH, 'synth', { 'index.html': '<p>synth</p>' });
    await put(s.gw.deps.sites!, 1, DRUMS, 'drums', { 'index.html': '<p>drums</p>' });
    const wait = async (pred: () => boolean) => {
      for (let i = 0; !pred() && i < 300; i++) await new Promise((r) => setTimeout(r, 10));
      expect(pred()).toBe(true);
    };
    await wait(() => s.gw.deps.sites!.ofUser(1).login === 'skmp');
    const p = users.profiles.get(1)! as UserProfile;
    delete p.projects[DRUMS];
    delete p.projects[SYNTH];
    p.projects['cccccccccccc'] = proj('cccccccccccc', 'synth');
    p.login = 'skmp2';
    await wait(() => s.audit.entries.some((e) => e.event === 'site-orphaned'));
    const events = s.audit.entries.filter((e) => e.event.startsWith('site-'));
    expect(events).toEqual(
      expect.arrayContaining([
        { event: 'site-orphaned', actor: null, target: 'skmp2/drums', result: 'ok', reason: `project ${DRUMS} is gone: not served` },
        { event: 'site-reattached', actor: null, target: 'skmp2/synth', result: 'ok', reason: `from project ${SYNTH} to cccccccccccc (same slug)` },
        { event: 'site-host-changed', actor: null, target: 'skmp.hlgpub.test → skmp2.hlgpub.test', result: 'ok' },
      ]),
    );
    expect(events).toHaveLength(3);
  });
});
