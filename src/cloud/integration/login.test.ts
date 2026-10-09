/**
 * Gateway in process (spec §13.11): login, refused login, ACL edits without a restart, an invalid ACL, revocation
 * (sessions end and the workspace stops within 15 s), sign-out. Real gateway, process backend, fake GitHub.
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CloudHarness } from '../testing/harness';
import { createProject, defaultAclYaml, descendantProcesses, eventually, makeFakeBuilds, startCloudHarness } from '../testing/harness';

const skip = process.platform === 'win32';
const ALICE = { id: 1001, login: 'alice', name: 'Alice' };
const BOB = { id: 1002, login: 'bob', name: 'Bob' };
const CAROL = { id: 1003, login: 'carol' };

describe.skipIf(skip)('login and the ACL — cloud mode is Linux-only (spec §13)', () => {
  let h: CloudHarness;
  let tmp: string;
  const savedHome = process.env.HALUGRAPH_HOME;

  beforeAll(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg login ü-'));
    process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
    const builds = await makeFakeBuilds(tmp);
    h = await startCloudHarness({ users: [ALICE, BOB, CAROL], admins: ['alice'], ...builds, aclYaml: defaultAclYaml([ALICE, BOB], ['alice']) });
  }, 60_000);

  afterAll(async () => {
    await h?.close();
    if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
    else process.env.HALUGRAPH_HOME = savedHome;
    await fsp.rm(tmp, { recursive: true, force: true });
    expect(descendantProcesses().filter((p) => /halugraph-cloud|halugraph\.js|http-backend/.test(p.args))).toEqual([]);
  }, 60_000);

  it('signs in through GitHub: a session cookie, /_/api/me; signed in, / stays the landing page and its Sign in goes to the dashboard', async () => {
    const alice = await h.signIn('alice');
    expect(alice.cookie).toMatch(/^hlg_session=[A-Za-z0-9_-]{43}$/);
    const me = await alice.get('/_/api/me');
    expect(me.status).toBe(200);
    expect(me.headers['cache-control']).toBe('no-store');
    expect(me.json()).toMatchObject({ user: { id: 1001, login: 'alice', name: 'Alice', role: 'admin' }, githubAuthorized: true, projects: [] });
    const navigate = { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    // the landing page, signed in too: the same page as signed out (spec §13.14)
    const root = await alice.request({ path: '/', headers: navigate });
    expect(root.status).toBe(200);
    expect(root.text).toContain('href="/_/auth/login?return=%2F"');
    expect(root.text).toBe((await h.request({ path: '/', headers: navigate })).text);
    // its Sign in (and a sign-in without a return): the dashboard, GET and HEAD, no GitHub round trip, no audit line
    const before = (await h.gateway.deps.audit.read(undefined, 500)).entries.length;
    for (const method of ['GET', 'HEAD'])
      for (const p of ['/_/auth/login?return=%2F', '/_/auth/login']) {
        const r = await alice.request({ method, path: p, headers: navigate });
        expect([method, p, r.status, r.headers.location]).toEqual([method, p, 302, '/alice/']);
        expect(r.headers['set-cookie'] ?? [], p).toEqual([]);
        expect(r.headers['cache-control'], p).toBe('no-store');
        expect(r.headers['referrer-policy'], p).toBe('no-referrer');
      }
    expect((await h.gateway.deps.audit.read(undefined, 500)).entries.length).toBe(before);
    // the dashboard's one-click re-authorization names its return: GitHub, as before
    const reauth = await alice.request({ path: `/_/auth/login?return=${encodeURIComponent('/alice/?target=synth')}`, headers: navigate });
    expect(reauth.status).toBe(302);
    expect(String(reauth.headers.location)).toMatch(/\/login\/oauth\/authorize\?/);
  });

  it('refuses a GitHub account the ACL does not list, without a session', async () => {
    await expect(h.signIn('carol')).rejects.toThrow(/refused/);
    const audit = await h.gateway.deps.audit.read(undefined, 50);
    expect(audit.entries.some((e) => e.result === 'refused' && (e.reason ?? '').includes('cloud-acl-denied'))).toBe(true);
  });

  it('applies an ACL edit at the next login without a restart, and an invalid ACL denies everyone', async () => {
    await h.writeAcl(defaultAclYaml([ALICE, BOB, CAROL], ['alice']));
    const carol = await h.signIn('carol');
    expect((await carol.get('/_/api/me')).status).toBe(200);
    await h.writeAcl('version: 1\nusers:\n  - github: alice\n    id: 1001\n    role: admin\n    bogus: 1\n');
    await expect(h.signIn('alice')).rejects.toThrow(/refused/);
    await expect(h.signIn('bob')).rejects.toThrow(/refused/);
    // existing sessions keep the last valid ACL
    expect((await carol.get('/_/api/me')).status).toBe(200);
    await h.writeAcl(defaultAclYaml([ALICE, BOB, CAROL], ['alice']));
    expect((await (await h.signIn('alice')).get('/_/api/me')).status).toBe(200);
  });

  it('a flood of login starts from one IPv6 /48 is audited with a bounded number of lines, and users still sign in (round 4)', async () => {
    const answers: number[] = [];
    for (let i = 0; i < 40; i++) answers.push((await h.request({ path: '/_/auth/login', headers: { 'x-halugraph-client-ip': `2001:db8:77:${((i * 4099) & 0xffff).toString(16)}::1` } })).status);
    expect(answers.every((s) => s === 302)).toBe(true);
    const audit = await h.gateway.deps.audit.read(undefined, 200);
    // the first 5 of the minute one line each; the rest are counted into one line when the minute is over
    expect(audit.entries.filter((e) => e.event === 'login-started' && (e.ip ?? '').startsWith('2001:db8:77:'))).toHaveLength(5);
    expect((await (await h.signIn('bob')).get('/_/api/me')).status).toBe(200);
  });

  it('a flood of refused cross-origin requests from one /64 and from one /48 writes a bounded number of audit lines (round 5)', async () => {
    const hex = (n: number) => n.toString(16);
    const evil = (ip: string) => h.request({ method: 'POST', path: '/_/api/logout', headers: { 'content-type': 'application/json', origin: 'https://evil.test', 'x-halugraph-client-ip': ip }, body: '{}' });
    // fresh interface ids of 2001:db8:64:1::/64, then fresh /64s of 2001:db8:48::/48 (deterministic, no randomness needed)
    const ips = [
      ...Array.from({ length: 800 }, (_, i) => `2001:db8:64:1:${hex((i * 7919) & 0xffff)}:${hex((i * 104729) & 0xffff)}::${hex(i + 1)}`),
      ...Array.from({ length: 800 }, (_, i) => `2001:db8:48:${hex(i)}::${hex((i * 31) & 0xffff || 1)}`),
    ];
    const statuses: number[] = [];
    for (let i = 0; i < ips.length; i += 50) statuses.push(...(await Promise.all(ips.slice(i, i + 50).map(async (ip) => (await evil(ip)).status))));
    expect(statuses.every((s) => s === 403)).toBe(true);
    await eventually(async () => (h.gateway.refusalStats().inFlight === 0 ? true : undefined), 10_000, 20);
    const refused = (await h.gateway.deps.audit.read(undefined, 500)).entries.filter((e) => e.event === 'request-refused');
    expect(refused.filter((e) => (e.ip ?? '').startsWith('2001:db8:64:1:'))).toHaveLength(1);
    expect(refused.filter((e) => (e.ip ?? '').startsWith('2001:db8:48:'))).toHaveLength(5);
    // the rest wait in one count for the /48's summary line; memory holds a handful of keys
    const stats = h.gateway.refusalStats();
    expect(stats).toMatchObject({ summaries: 1, counted: 795, inFlight: 0 });
    expect(stats.keys).toBeLessThan(1700);
    expect((await h.gateway.deps.audit.verify()).ok).toBe(true);
  }, 60_000);

  it('answers signed-out requests: 401 for the API, a login redirect for pages', async () => {
    const api = await h.request({ path: '/_/api/me' });
    expect(api.status).toBe(401);
    expect(api.json()).toMatchObject({ error: 'signed out' });
    const page = await h.request({ path: '/alice/', headers: { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } });
    expect(page.status).toBe(302);
    expect(page.headers.location).toBe('/_/auth/login?return=%2Falice%2F');
  });

  it('logs out with Clear-Site-Data; the cookie no longer works', async () => {
    const bob = await h.signIn('bob');
    const out = await bob.post('/_/api/logout', {});
    expect(out.status).toBeLessThan(300);
    expect(out.headers['clear-site-data']).toBe('"cache", "storage"');
    expect((await bob.get('/_/api/me')).status).toBe(401);
  });

  it('revokes a user removed from the ACL within 15 s: sessions end and the workspace stops', async () => {
    const carol = await h.signIn('carol');
    await createProject(carol, 'carols-synth');
    expect(h.gateway.deps.workspaces.status(CAROL.id).status).toBe('running');
    const t0 = performance.now();
    await h.writeAcl(defaultAclYaml([ALICE, BOB], ['alice']));
    await eventually(async () => ((await carol.get('/_/api/me')).status === 401 && h.gateway.deps.workspaces.status(CAROL.id).status === 'stopped' ? true : undefined), 20_000, 200);
    expect(performance.now() - t0).toBeLessThan(16_000);
    expect((await h.gateway.deps.wsd.status()).some((r) => r.user === CAROL.id)).toBe(false);
    // the data stays
    const profile = await h.gateway.deps.users.get(CAROL.id);
    expect(Object.values(profile!.projects).map((p) => p.slug)).toEqual(['carols-synth']);
  }, 180_000);
});
