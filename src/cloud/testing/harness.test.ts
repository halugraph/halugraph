import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseAcl } from '../auth/acl';
import { cloudConfigProblem, sameSite } from '../config';
import { HALUGRAPH_VERSION } from '../../shared/version';
import { verifyPassword } from '../auth/passwords';
import { parseHlgYaml } from '../../shared/yaml';
import { publishHostOf, siteOriginOf } from '../../shared/cloudNames';
import type { WsdApi } from '../contracts';
import { WORKSPACE_KEY_HEADER } from '../../shared/cloudApi';
import {
  defaultAclYaml,
  descendantProcesses,
  freePort,
  HARNESS_PASSWORD_N,
  harnessAiConfig,
  harnessAiModels,
  harnessConfig,
  harnessGatewayOptions,
  loopbackLookup,
  PUBLISH_DOMAIN,
  wsdToEndpoint,
  eventually,
  passwordAclYaml,
  retainedArrayBuffers,
  seedTemplateRepo,
  startCloudHarness,
  startPauseRelay,
  waitForStall,
  type CloudHarness,
  type HarnessSession,
  type HarnessTemplate,
} from './harness';
import type { FakeGithub } from './fakeGithub';
import { OPENCODE_GUARD_ENV } from './opencodeGuards';
import { FAKE_GEMINI_KEY } from './fakeGemini';
import { aiSocketPath } from '../ai/protocol';

const linuxOnly = process.platform === 'win32';

describe('harness configuration', () => {
  it('writes an ACL the identity area accepts: every user pinned by id, admins marked', () => {
    const yaml = defaultAclYaml(
      [
        { id: 1001, login: 'alice' },
        { id: 1002, login: 'bob' },
      ],
      ['alice'],
    );
    const parsed = parseAcl(yaml, { quotaGb: 200, cpus: 8, memoryGb: 12, pids: 8192, maxProjects: 100, maxRunningProjects: 8 });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.acl.users.map((u) => [u.github, u.id, u.role])).toEqual([
        ['alice', 1001, 'admin'],
        ['bob', 1002, 'user'],
      ]);
    }
    expect(parseAcl(defaultAclYaml([], []), { quotaGb: 200, cpus: 8, memoryGb: 12, pids: 8192, maxProjects: 100, maxRunningProjects: 8 }).ok).toBe(true);
  });

  it('auth: password — writes a password file the identity area accepts: login, a scrypt hash, admins marked; no hash without a password', async () => {
    const limitsMax = { quotaGb: 200, cpus: 8, memoryGb: 12, pids: 8192, maxProjects: 100, maxRunningProjects: 8 };
    const yaml = await passwordAclYaml(
      [
        { id: 1, login: 'alice', password: 'alice pässword ✨' },
        { id: 2, login: 'bob', password: 'bob-password' },
        { id: 3, login: 'carol' },
      ],
      ['alice'],
    );
    const parsed = parseAcl(yaml, limitsMax, 'password');
    expect(parsed.ok, JSON.stringify(parsed)).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.acl.users.map((u) => [u.login, u.role, u.github, u.id])).toEqual([
      ['alice', 'admin', undefined, undefined],
      ['bob', 'user', undefined, undefined],
      ['carol', 'user', undefined, undefined],
    ]);
    const [alice, bob, carol] = parsed.acl.users;
    expect(alice.password).toMatch(new RegExp(`^scrypt\\$${HARNESS_PASSWORD_N}\\$8\\$1\\$`));
    expect(await verifyPassword(alice.password!, 'alice pässword ✨')).toBe(true);
    expect(await verifyPassword(alice.password!, 'bob-password')).toBe(false);
    expect(await verifyPassword(bob.password!, 'bob-password')).toBe(true);
    expect(carol.password).toBeUndefined();
    // a GitHub ACL is not a password file (and the other way round)
    expect(parseAcl(defaultAclYaml([{ id: 1, login: 'alice' }], []), limitsMax, 'password').ok).toBe(false);
    expect(parseAcl(yaml, limitsMax, 'github').ok).toBe(false);
    expect(parseAcl(await passwordAclYaml([], []), limitsMax, 'password').ok).toBe(true);
  });

  it('builds a process-backend config on hlg.localhost with previews on hlgpv.localhost (same port)', () => {
    const c = harnessConfig({ port: 4321, dataDir: '/tmp/d d', aclPath: '/tmp/acl.yaml', githubUrl: 'http://127.0.0.1:9' });
    expect(c).toMatchObject({
      publicUrl: 'http://hlg.localhost:4321',
      previewDomain: 'hlgpv.localhost',
      previewPort: 4321,
      listen: { kind: 'tcp', host: '127.0.0.1', port: 4321 },
      backend: 'process',
      insecureDev: true,
      github: { apiUrl: 'http://127.0.0.1:9', webUrl: 'http://127.0.0.1:9', gitUrl: 'http://127.0.0.1:9' },
      version: `${HALUGRAPH_VERSION}-dev`,
    });
    expect(c.github.apiUrl).not.toBe('https://api.github.com');
    const o = harnessConfig({ port: 1, dataDir: '/d', aclPath: '/a', githubUrl: 'http://x', overrides: { idle: { stopAfterMin: 1, unattendedMaxH: 8 }, capacity: { maxConcurrentJobs: 1 } as never } });
    expect(o.idle).toEqual({ stopAfterMin: 1, unattendedMaxH: 8 });
    expect(o.capacity).toMatchObject({ maxConcurrentJobs: 1, maxRunningWorkspaces: 6 });
  });

  it('previewSameSite: previews on <id>.hlg.localhost — the public host\'s own site, like ornio (spec §13.7, §13.11)', () => {
    const same = harnessConfig({ port: 4321, dataDir: '/tmp/d d', aclPath: '/tmp/acl.yaml', githubUrl: 'http://127.0.0.1:9', previewSameSite: true });
    expect(same).toMatchObject({ publicUrl: 'http://hlg.localhost:4321', previewDomain: 'hlg.localhost', previewSameSite: true, previewPort: 4321 });
    // the configuration's own same-site rule agrees (cloud.yaml would need preview_same_site: true for it)
    expect(sameSite('hlg.localhost', same.previewDomain)).toBe(true);
    expect(cloudConfigProblem(same)).toBeNull();
    for (const cross of [harnessConfig({ port: 4321, dataDir: '/d', aclPath: '/a', githubUrl: 'http://127.0.0.1:9' }), harnessConfig({ port: 4321, dataDir: '/d', aclPath: '/a', githubUrl: 'http://127.0.0.1:9', previewSameSite: false })]) {
      expect(cross).toMatchObject({ previewDomain: 'hlgpv.localhost', previewSameSite: false });
      expect(sameSite('hlg.localhost', cross.previewDomain)).toBe(false);
    }
  });

  it('(spec §13.13) publishing is on: hlgpub.localhost (its own site), access everyone, the defaults, no disk minimum; publish: null turns it off', () => {
    expect(PUBLISH_DOMAIN).toBe('hlgpub.localhost');
    for (const previewSameSite of [false, true]) {
      const c = harnessConfig({ port: 4321, dataDir: '/tmp/d d', aclPath: '/tmp/acl.yaml', githubUrl: 'http://127.0.0.1:9', previewSameSite });
      expect(c.publish).toEqual({ domain: 'hlgpub.localhost', access: 'everyone', maxSites: 10, maxSiteBytes: 100 * 1024 * 1024, maxSiteFiles: 5000 });
      expect(c.store.hostMinFreeGb).toBe(0);
      // the configuration's own rules accept it next to both preview setups (a separate site from hlg.localhost)
      expect(cloudConfigProblem(c)).toBeNull();
      expect(sameSite('hlg.localhost', 'hlgpub.localhost')).toBe(false);
    }
    expect(harnessConfig({ port: 1, dataDir: '/d', aclPath: '/a', githubUrl: 'http://x', overrides: { publish: null } }).publish).toBeNull();
    // a test's own limits (smaller than cloud.yaml allows) replace the whole publishing configuration
    const small = harnessConfig({ port: 1, dataDir: '/d', aclPath: '/a', githubUrl: 'http://127.0.0.1:9', overrides: { publish: { domain: 'hlgpub.localhost', access: 'acl', maxSites: 2, maxSiteBytes: 4096, maxSiteFiles: 3 } } });
    expect(small.publish).toEqual({ domain: 'hlgpub.localhost', access: 'acl', maxSites: 2, maxSiteBytes: 4096, maxSiteFiles: 3 });
    expect(cloudConfigProblem(small)).toBeNull();
  });

  it('(featured, spec §13.16) passes the gateway\'s featured intervals through as given — the sweep, its grace, the card extractions — and nothing it was not given', () => {
    expect(harnessGatewayOptions({ users: [], featuredSweepIntervalMs: 300, featuredGraceMs: 5_000, siteCardConcurrency: 2 })).toEqual({ featuredSweepIntervalMs: 300, featuredGraceMs: 5_000, siteCardConcurrency: 2 });
    expect(harnessGatewayOptions({ users: [], siteSweepIntervalMs: 300, idleIntervalMs: 1000, usageIntervalMs: 2000 })).toEqual({ siteSweepIntervalMs: 300, idleIntervalMs: 1000, usageIntervalMs: 2000 });
    expect(harnessGatewayOptions({ users: [], featuredGraceMs: 0 })).toStrictEqual({ featuredGraceMs: 0 });
    // absent stays absent (not even an undefined key): the gateway's defaults (60 s, FEATURED_UNPIN_GRACE_MS, 4)
    expect(harnessGatewayOptions({ users: [] })).toStrictEqual({});
    expect(harnessGatewayOptions({ users: [], ogDir: null, downloadsDir: null })).toStrictEqual({ ogDir: null, downloadsDir: null });
  });

  it('finds free ports', async () => {
    const p = await freePort();
    expect(p).toBeGreaterThan(0);
    expect(p).toBeLessThan(65536);
  });
});

describe.skipIf(linuxOnly)('the harness — cloud mode is Linux-only (spec §13)', () => {
  it('signs a user in through the fake GitHub and leaves nothing running', async () => {
    const h = await startCloudHarness({ users: [{ id: 1001, login: 'alice', name: 'Alice' }], admins: ['alice'] });
    try {
      expect(h.url).toBe(`http://hlg.localhost:${h.port}`);
      const alice = await h.signIn('alice');
      expect(alice.cookie).toMatch(/^hlg_session=/);
      const me = await alice.get('/_/api/me');
      expect(me.status).toBe(200);
      expect(me.json()).toMatchObject({ user: { id: 1001, login: 'alice', role: 'admin' }, workspace: { status: 'stopped' } });
      await expect(h.signIn('mallory')).rejects.toThrow();
    } finally {
      await h.close();
    }
    expect(descendantProcesses().filter((p) => /halugraph-cloud|git http-backend/.test(p.args))).toEqual([]);
  }, 60_000);

  // (OpenCode, spec §11.9, §13.11) the workspace server — and so every project server and terminal it starts, which
  // inherit its environment — runs with the OpenCode guards, without the developer's model sign-ins or OpenCode settings
  it('a workspace runs with the OpenCode guards and no model sign-in or OpenCode setting of the developer\'s', async () => {
    const developer = { HLG_TEST_DEVELOPER_API_KEY: 'sk-of-the-developer', OPENCODE_AUTH_CONTENT: 'auth-of-the-developer', OPENCODE_CONFIG_CONTENT: '{"model":"of/the-developer"}', OPENCODE_DISABLE_AUTOUPDATE: '0' };
    const saved = Object.fromEntries(Object.keys(developer).map((k) => [k, process.env[k]]));
    Object.assign(process.env, developer);
    let h: CloudHarness<FakeGithub | null>;
    try {
      h = await startCloudHarness({ users: [{ id: 1001, login: 'alice' }] });
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    try {
      await h.signIn('alice');
      h.gateway.deps.workspaces.start((await h.gateway.deps.users.get(1001))!);
      await eventually(async () => (h.gateway.deps.workspaces.status(1001).status === 'running' ? true : undefined), 60_000);
      const keyFile = path.join(h.dataDir, 'run', '1001', 'workspace.key');
      const supervisor = descendantProcesses().find((p) => p.args.includes(keyFile));
      expect(supervisor, 'the workspace supervisor').toBeDefined();
      const environ = fs.readFileSync(`/proc/${supervisor!.pid}/environ`, 'utf8').split('\0');
      for (const [k, v] of Object.entries(OPENCODE_GUARD_ENV)) expect(environ).toContain(`${k}=${v}`);
      expect(environ.filter((e) => /^[^=]*_API_KEY=/i.test(e) || /^OPENCODE_AUTH_CONTENT=/i.test(e))).toEqual([]);
      expect(environ.join('\n')).not.toMatch(/of-the-developer|of\/the-developer|OPENCODE_DISABLE_AUTOUPDATE=0/);
    } finally {
      await h.close();
    }
  }, 90_000);
});

describe('(halugraph AI, spec §13.17) harnessAiConfig: cloud.yaml\'s defaults, a price for any clock', () => {
  it('true → the defaults; a partial changes only what it names; the config passes cloudConfigProblem', () => {
    const d = harnessAiConfig();
    expect(d).toMatchObject({ access: 'everyone', dailyBudgetMicroUsd: 5_000_000, totalBudgetMicroUsd: 15_000_000, model: 'gemini-3.8-flash', thinking: 'medium', maxOutputTokens: 32_000, contextTokens: 1_048_576, maxRequestBytes: 50 * 1024 * 1024, concurrencyPerUser: 4, concurrencyTotal: 12 });
    expect(d.prices).toEqual([{ model: 'gemini-3.8-flash', from: '2000-01-01', inputPico: 750_000, outputPico: 3_750_000, cachedInputPico: 75_000, audioInputPico: 750_000 }]);
    expect(harnessAiConfig(true)).toEqual(d);
    expect(harnessAiConfig({ dailyBudgetMicroUsd: 0, access: 'acl' })).toEqual({ ...d, dailyBudgetMicroUsd: 0, access: 'acl' });
    const cfg = harnessConfig({ port: 4000, dataDir: '/tmp/x', aclPath: '/tmp/x/acl.yaml', githubUrl: 'http://127.0.0.1:9', overrides: { ai: d } });
    expect(cloudConfigProblem(cfg)).toBeNull();
  });

  it('harnessAiModels: Helium, then Carbon, each with a price; a partial still changes the rest', () => {
    const two = harnessAiModels();
    expect(two.models!.map((m) => m.model)).toEqual(['gemini-helium', 'gemini-4-carbon']);
    expect(two.prices.map((p) => [p.model, p.from])).toEqual([['gemini-4-carbon', '2000-01-01'], ['gemini-helium', '2000-01-01']]);
    expect(harnessAiModels({ dailyBudgetMicroUsd: 7 })).toEqual({ ...two, dailyBudgetMicroUsd: 7 });
    const cfg = harnessConfig({ port: 4000, dataDir: '/tmp/x', aclPath: '/tmp/x/acl.yaml', githubUrl: 'http://127.0.0.1:9', overrides: { ai: two } });
    expect(cloudConfigProblem(cfg)).toBeNull();
  });
});

describe.skipIf(linuxOnly)('(halugraph AI, spec §13.17) the harness and the fake Gemini — cloud mode is Linux-only (spec §13)', () => {
  it.each(['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'])('refuses to start with %s in its environment (with or without ai), before anything starts', async (name) => {
    const saved = process.env[name];
    process.env[name] = 'AIza-a-key-that-must-never-be-used';
    try {
      const before = descendantProcesses().length;
      await expect(startCloudHarness({ users: [{ id: 1001, login: 'alice' }] })).rejects.toThrow(new RegExp(`${name}.*fake Gemini`));
      await expect(startCloudHarness({ users: [{ id: 1001, login: 'alice' }], ai: true })).rejects.toThrow(name);
      expect(descendantProcesses().length).toBe(before);
    } finally {
      if (saved === undefined) delete process.env[name];
      else process.env[name] = saved;
    }
  });

  it('without ai: no fake Gemini, no ai: in the configuration, no broker client', async () => {
    const h = await startCloudHarness({ users: [{ id: 1001, login: 'alice' }] });
    try {
      expect(h.ai).toBeNull();
      expect(h.config.ai ?? null).toBeNull();
      expect(h.gateway.deps.ai).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  it("ai: true — the fake Gemini on loopback, the broker in process (state in data_dir), /me's ai; a workspace start makes its socket; close leaves nothing", async () => {
    const h = await startCloudHarness({ users: [{ id: 1001, login: 'alice' }], ai: true });
    let geminiUrl = '';
    try {
      expect(h.ai).not.toBeNull();
      geminiUrl = h.ai!.gemini.url;
      expect(geminiUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(h.ai!.stateDir).toBe(path.join(h.dataDir, 'halugraph-ai'));
      expect(h.config.ai).toEqual(harnessAiConfig());
      expect(h.gateway.deps.ai).toBeDefined();
      const alice = await h.signIn('alice');
      const me = (await alice.get('/_/api/me')).json();
      expect(me.ai).toMatchObject({ model: 'gemini-3.8-flash', usedMicroUsd: 0, budgetMicroUsd: 5_000_000 });
      expect(me.ai.problem).toBeUndefined();
      h.gateway.deps.workspaces.start((await h.gateway.deps.users.get(1001))!);
      await eventually(async () => (h.gateway.deps.workspaces.status(1001).status === 'running' ? true : undefined), 60_000);
      const sock = aiSocketPath(h.config, { userId: 1001, seq: (await h.gateway.deps.users.get(1001))!.seq });
      await eventually(async () => (fs.existsSync(sock) ? true : undefined), 20_000);
      // the broker restarts on the same state (attachments.json): its socket is back without a sync
      await h.ai!.restartBroker();
      await eventually(async () => (fs.existsSync(sock) ? true : undefined), 20_000);
      expect(FAKE_GEMINI_KEY).not.toBe('');
    } finally {
      await h.close();
    }
    // the fake is closed with the harness
    await expect(new Promise((resolve, reject) => http.get(geminiUrl, resolve).on('error', reject))).rejects.toThrow();
    expect(descendantProcesses().filter((p) => /halugraph-cloud|git http-backend/.test(p.args))).toEqual([]);
  }, 120_000);
});

/** One GET through a real http client on `url`, every name resolved to 127.0.0.1 (`loopbackLookup`). */
function getThroughLookup(url: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { lookup: loopbackLookup, agent: false, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (d: string) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
  });
}

describe.skipIf(linuxOnly)('published sites of the harness (spec §13.13, §13.11) — cloud mode is Linux-only (spec §13)', () => {
  it('siteHost / siteOrigin follow the configuration (the preview port rule); a site host reaches the gateway\'s site host, never the public host', async () => {
    const h = await startCloudHarness({ users: [{ id: 1001, login: 'alice' }] });
    try {
      expect(h.siteHost('alice')).toBe(`alice.hlgpub.localhost:${h.port}`);
      expect(h.siteHost('Alice')).toBe(`alice.hlgpub.localhost:${h.port}`);
      expect(h.siteOrigin('alice')).toBe(`http://alice.hlgpub.localhost:${h.port}`);
      expect(h.siteOrigin('alice')).toBe(siteOriginOf(h.config.publicUrl, PUBLISH_DOMAIN, h.config.previewPort, 'alice'));
      expect(publishHostOf(new URL(h.siteOrigin('alice')).host, h.config.publish!.domain)).toEqual({ kind: 'user', label: 'alice', trailingDot: false });
      // the origin resolves (every name to 127.0.0.1, as the e2e browser maps *.localhost) and reaches the gateway as a
      // site host: nothing is published, so its 404 page — not the 421 of an unknown host, and no cookie even when sent
      const site = await getThroughLookup(`${h.siteOrigin('alice')}/`, { cookie: 'hlg_session=forged' });
      expect(site.status, site.body.slice(0, 300)).toBe(404);
      expect(site.headers['set-cookie']).toBeUndefined();
      expect(site.headers['x-robots-tag']).toBeUndefined();
      expect((await h.request({ path: '/', host: h.siteHost('nobody') })).status).toBe(404);
      // the apex sends visitors to halugraph itself
      const apex = await h.request({ path: '/any/path', host: `${PUBLISH_DOMAIN}:${h.port}` });
      expect([apex.status, apex.headers.location]).toEqual([302, `${h.url}/`]);
      // two labels deep is no host of halugraph
      expect((await h.request({ path: '/', host: `a.alice.${PUBLISH_DOMAIN}:${h.port}` })).status).toBe(421);
      // the public host is unchanged
      expect((await h.request({ path: '/_/health' })).status).toBe(200);
    } finally {
      await h.close();
    }
  }, 60_000);

  it('(featured, spec §13.16) apexHost / apexOrigin: the publish domain itself with the preview port rule (<A>); nothing pinned → the apex redirects to public_url', async () => {
    const h = await startCloudHarness({ users: [{ id: 1001, login: 'alice' }], featuredSweepIntervalMs: 300 });
    try {
      expect(h.apexHost()).toBe(`hlgpub.localhost:${h.port}`);
      expect(h.apexOrigin()).toBe(`http://hlgpub.localhost:${h.port}`);
      // <A> is <login>'s origin without the login: the scheme of public_url and the same port
      expect(h.apexOrigin()).toBe(h.siteOrigin('alice').replace('//alice.', '//'));
      expect(publishHostOf(h.apexHost(), h.config.publish!.domain)).toEqual({ kind: 'apex' });
      const apex = await h.request({ path: '/', host: h.apexHost() });
      expect([apex.status, apex.headers.location]).toEqual([302, `${h.url}/`]);
      expect(apex.headers['set-cookie']).toBeUndefined();
    } finally {
      await h.close();
    }
  }, 60_000);

  it('publishing off (config.publish: null): siteHost / siteOrigin throw, and the publish domain is no host of halugraph', async () => {
    const h = await startCloudHarness({ users: [{ id: 1001, login: 'alice' }], config: { publish: null } });
    try {
      expect(h.config.publish).toBeNull();
      expect(() => h.siteOrigin('alice')).toThrow(/publishing is off/);
      expect(() => h.siteHost('alice')).toThrow(/publishing is off/);
      expect(() => h.apexOrigin()).toThrow(/publishing is off/);
      expect(() => h.apexHost()).toThrow(/publishing is off/);
      expect((await h.request({ path: '/', host: `alice.${PUBLISH_DOMAIN}:${h.port}` })).status).toBe(421);
    } finally {
      await h.close();
    }
  }, 60_000);

  it('restartGateway: the same data folder, port, secrets and wsd (wrapWsd once) — a session survives; close() closes the new one and leaves nothing running', async () => {
    let wraps = 0;
    const h = await startCloudHarness({
      users: [{ id: 1001, login: 'alice' }],
      admins: ['alice'],
      wrapWsd: (w: WsdApi) => {
        wraps++;
        return w;
      },
    });
    try {
      const alice = await h.signIn('alice');
      const before = h.gateway;
      const wsd = before.deps.wsd;
      const me = (await alice.get('/_/api/me')).json();
      await h.gateway.deps.users.update(1001, (p) => ({ ...p, projects: { ...p.projects, abcdefabcdef: { id: 'abcdefabcdef', slug: 'kept', previewId: 'keptpreview23456', createdAt: '2026-10-02T00:00:00.000Z' } } }));
      const after = await h.restartGateway();
      expect(after).toBe(h.gateway);
      expect(after).not.toBe(before);
      expect(after.port).toBe(h.port);
      expect(after.deps.wsd).toBe(wsd);
      expect(wraps).toBe(1);
      // the old gateway is closed: the port answers the new one, with what the data folder holds
      const again = await alice.get('/_/api/me');
      expect(again.status, again.text.slice(0, 200)).toBe(200);
      expect(again.json().user).toEqual(me.user);
      expect(again.json().projects.map((p: { slug: string }) => p.slug)).toContain('kept');
      // the published-site store reopened on the same folder (spec §13.13 Restarts)
      expect(fs.statSync(path.join(h.dataDir, 'sites')).isDirectory()).toBe(true);
      expect(after.deps.sites).toBeDefined();
      expect(after.deps.sites).not.toBe(before.deps.sites);
    } finally {
      await h.close();
    }
    expect(descendantProcesses().filter((p) => /halugraph-cloud|git http-backend/.test(p.args))).toEqual([]);
  }, 90_000);
});

describe.skipIf(linuxOnly)('wsdToEndpoint: a hostile or scripted workspace for the gateway (spec §13.11, §13.13) — cloud mode is Linux-only (spec §13)', () => {
  it('sends the gateway to the test\'s own supervisor with its key; the workspace stays running across restartGateway; stop forgets it', async () => {
    const KEY = 'k'.repeat(43);
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers[WORKSPACE_KEY_HEADER] === KEY ? 'with the key' : 'WITHOUT the key'}`);
      req.resume();
      const answers: Record<string, unknown> = {
        '/control/projects': { projects: [] },
        '/control/activity': { lastActivityAt: null, projects: [] },
        '/control/usage': { projects: [], trashBytes: 0, measuredAt: '2026-10-01T10:00:00.000Z' },
      };
      const body = answers[req.url ?? ''];
      res.writeHead(body === undefined ? 404 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body ?? { error: 'not found' }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as net.AddressInfo).port;
    const h = await startCloudHarness({ users: [{ id: 1001, login: 'alice' }], wrapWsd: wsdToEndpoint({ host: '127.0.0.1', port, key: KEY }) });
    try {
      await h.signIn('alice');
      const running = () => eventually(async () => (h.gateway.deps.workspaces.status(1001).status === 'running' ? true : undefined), 30_000);
      h.gateway.deps.workspaces.start((await h.gateway.deps.users.get(1001))!);
      await running();
      await eventually(async () => (seen.length > 0 ? true : undefined), 30_000);
      expect(seen.filter((l) => !l.endsWith('with the key'))).toEqual([]);
      expect(await h.gateway.deps.wsd.status()).toEqual([{ user: 1001, seq: expect.any(Number), endpoint: { host: '127.0.0.1', port, key: KEY, startedAt: '2026-10-01T10:00:00.000Z', version: h.config.version } }]);
      // a gateway restart re-attaches the workspace that kept running (the wrapper is the same one)
      await h.restartGateway();
      await running();
      await h.gateway.deps.wsd.stopWorkspace(1001, 'test');
      expect(await h.gateway.deps.wsd.status()).toEqual([]);
      expect(await h.gateway.deps.wsd.usage(1001)).toBeNull();
    } finally {
      await h.close();
      await new Promise((r) => server.close(r));
    }
  }, 90_000);
});

/** A project record for `s`'s user with this preview id, written straight into the profile (no workspace is started). */
async function seedPreview(h: CloudHarness<FakeGithub | null>, s: HarnessSession, previewId: string, slug = 'synth'): Promise<void> {
  const me = (await s.get('/_/api/me')).json() as { user: { id: number } };
  const projectId = createHash('sha256').update(previewId).digest('hex').slice(0, 12);
  await h.gateway.deps.users.update(me.user.id, (p) => ({ ...p, projects: { ...p.projects, [projectId]: { id: projectId, slug, previewId, createdAt: '2026-10-02T00:00:00.000Z' } } }));
}

describe.skipIf(linuxOnly)('preview hosts of the harness (spec §13.7, §13.11) — cloud mode is Linux-only (spec §13)', () => {
  it('previewSameSite puts previews on <id>.hlg.localhost, the default on <id>.hlgpv.localhost; the gateway serves both as preview hosts', async () => {
    for (const previewSameSite of [false, true]) {
      const h = await startCloudHarness({ users: [{ id: 1001, login: 'alice' }], previewSameSite });
      try {
        const id = 'a'.repeat(16);
        const domain = previewSameSite ? 'hlg.localhost' : 'hlgpv.localhost';
        expect(h.config).toMatchObject({ publicUrl: h.url, previewDomain: domain, previewSameSite });
        expect(h.previewHost(id)).toBe(`${id}.${domain}:${h.port}`);
        expect(h.previewOrigin(id)).toBe(`http://${id}.${domain}:${h.port}`);
        // a preview host takes only GET and HEAD, and has no API (spec §13.7) …
        const post = await h.request({ method: 'POST', path: '/', host: h.previewHost(id), headers: { 'content-type': 'application/json' }, body: '{}' });
        expect([post.status, post.headers.allow]).toEqual([405, 'GET, HEAD']);
        const alice = await h.signIn('alice');
        expect((await h.request({ path: '/_/api/me', host: h.previewHost(id), cookie: alice.cookie })).status).toBe(404);
        // … while the public host stays the main site
        expect((await alice.get('/_/api/me')).status).toBe(200);
      } finally {
        await h.close();
      }
    }
  }, 120_000);

  it('previewStart: a navigation without a cookie → 302 to the hand-off with a signed state cookie (h = its SHA-256), r as asked (spec §13.7)', async () => {
    const h = await startCloudHarness({ users: [{ id: 1001, login: 'alice' }] });
    try {
      const id = 'a'.repeat(16);
      const s = await h.previewStart(id, '/preview/x/?a=b');
      expect(s.response.status).toBe(302);
      expect(s.response.headers['referrer-policy']).toBe('no-referrer');
      expect(s.stateCookie).toMatch(/^hlg_preview_state=1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
      const u = new URL(s.handoffUrl);
      expect([u.origin, u.pathname]).toEqual([h.url, '/_/preview-handoff']);
      expect([...u.searchParams.keys()].sort()).toEqual(['h', 'id', 'r']);
      expect(u.searchParams.get('id')).toBe(id);
      expect(u.searchParams.get('r')).toBe('/preview/x/?a=b');
      expect(u.searchParams.get('h')).toBe(createHash('sha256').update(s.stateCookie.slice(s.stateCookie.indexOf('=') + 1)).digest('base64url'));
      // the Preview frame's start is the same; the default path is the latest build
      const f = await h.previewStart(id, undefined, { dest: 'iframe' });
      expect(new URL(f.handoffUrl).searchParams.get('r')).toBe('/preview/latest/');
      expect(f.stateCookie).not.toBe(s.stateCookie);
    } finally {
      await h.close();
    }
  }, 60_000);

  it('previewAccess: the owner gets the access cookie (top-level and in the frame, both setups, both auth kinds); another user and an admin get the hand-off\'s 404 (spec §13.7)', async () => {
    const setups = [
      { auth: 'github', previewSameSite: false },
      { auth: 'github', previewSameSite: true },
      { auth: 'password', previewSameSite: true },
    ] as const;
    for (const setup of setups) {
      const h = await startCloudHarness({ ...setup, users: [{ id: 1001, login: 'alice', password: 'alice-password' }, { id: 1002, login: 'bob', password: 'bob-password' }], admins: ['alice'] });
      try {
        const alice = await h.signIn('alice');
        const bob = await h.signIn('bob');
        const mine = 'alicepreview2345';
        const bobs = 'bobpreview234567';
        await seedPreview(h, alice, mine);
        await seedPreview(h, bob, bobs);
        for (const dest of ['document', 'iframe'] as const) {
          const nav = { 'sec-fetch-site': dest === 'document' ? 'none' : setup.previewSameSite ? 'same-site' : 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': dest };
          const a = await h.previewAccess(alice, mine, '/preview/latest/?x=1', { dest });
          expect(a.cookie, JSON.stringify(setup)).toMatch(/^hlg_preview=1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
          expect(a.doneMarker).toMatch(/^hlg_preview_state=1\./);
          expect(a.location).toBe('/preview/latest/?x=1');
          expect(a.hops.map((r) => r.status)).toEqual([302, 302, 302]);
          for (const hop of a.hops) expect([hop.headers['referrer-policy'], hop.headers['cache-control']]).toEqual(['no-referrer', 'private, no-store']);
          // with the cookie the preview host goes on to the project — asleep, since nothing runs — never back to the start
          expect((await h.request({ path: '/preview/latest/', host: h.previewHost(mine), cookie: a.cookie, headers: nav })).status).toBe(503);
          expect((await h.request({ path: '/preview/latest/', host: h.previewHost(mine), headers: nav })).status).toBe(302);
        }
        // not the owner: the same 404 as an unknown id, for another user and for an admin
        await expect(h.previewAccess(bob, mine)).rejects.toThrow(/hand-off .* answered 404/);
        await expect(h.previewAccess(alice, bobs)).rejects.toThrow(/hand-off .* answered 404/);
        await expect(h.previewAccess(alice, 'c'.repeat(16))).rejects.toThrow(/hand-off .* answered 404/);
      } finally {
        await h.close();
      }
    }
  }, 120_000);
});

describe.skipIf(linuxOnly)('template repositories of the harness (spec §13.8, §13.11) — cloud mode is Linux-only (spec §13)', () => {
  const cleanEnv = (home: string): NodeJS.ProcessEnv => ({ PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', LC_ALL: 'C' });
  const git = (cwd: string, home: string, ...args: string[]) => execFileSync('git', args, { cwd, env: cleanEnv(home), encoding: 'utf8' }).trim();

  it('seedTemplateRepo: a project (halugraph init, then the files), plain files (with links), another default branch', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg harness tpl ü-'));
    try {
      const project = path.join(dir, 'templates', 'hw.git');
      await seedTemplateRepo(project, { id: 'hw', title: 'Hello world', description: 'A greeting.', content: { kind: 'project', files: { 'README.md': '# hi\n', 'link': { symlink: 'README.md' } } } });
      expect(git(project, dir, 'symbolic-ref', 'HEAD')).toBe('refs/heads/main');
      expect(git(project, dir, 'log', '--format=%s', 'main').split('\n')).toEqual(['template files', 'halugraph: initialize project']);
      expect(parseHlgYaml(git(project, dir, 'show', 'main:.hlg')).value).toMatchObject({ name: 'Hello world', description: 'A greeting.' });
      expect(git(project, dir, 'show', 'main:README.md')).toBe('# hi');
      expect(git(project, dir, 'ls-tree', 'main', 'link')).toMatch(/^120000 blob /);
      expect(git(project, dir, 'ls-tree', '--name-only', 'main')).toContain('graphs');

      const named = path.join(dir, 'templates', 'named.git');
      await seedTemplateRepo(named, { id: 'named', title: 'T', description: 'D', content: { kind: 'project', name: 'haluworld', description: 'Its own words.' }, defaultBranch: 'trunk', branch: 'stable' });
      expect(git(named, dir, 'symbolic-ref', 'HEAD')).toBe('refs/heads/trunk');
      expect(parseHlgYaml(git(named, dir, 'show', 'trunk:.hlg')).value).toMatchObject({ name: 'haluworld', description: 'Its own words.' });
      expect(git(named, dir, 'rev-parse', 'stable')).toBe(git(named, dir, 'rev-parse', 'trunk'));
      expect(git(named, dir, 'log', '--format=%s', 'trunk').split('\n')).toEqual(['halugraph: initialize project']);

      const files = path.join(dir, 'templates', 'files.git');
      await seedTemplateRepo(files, { id: 'files', title: 'F', description: 'D', content: { kind: 'files', files: { 'README.md': 'nothing here\n' } } });
      expect(git(files, dir, 'ls-tree', '--name-only', 'main')).toBe('README.md');

      const missing = path.join(dir, 'templates', 'missing.git');
      await seedTemplateRepo(missing, { id: 'missing', title: 'M', description: 'D', content: { kind: 'missing' } });
      expect(fs.existsSync(missing)).toBe(false);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('templates: served anonymously on loopback and listed in project_templates (both auth kinds); none → templateGit null', async () => {
    const templates: HarnessTemplate[] = [
      { id: 'haluworld', title: 'haluworld', description: 'Hello, world.' },
      { id: 'gone', title: 'Gone', description: 'Nothing there.', content: { kind: 'missing' }, branch: 'stable' },
    ];
    for (const auth of ['github', 'password'] as const) {
      const h = await startCloudHarness({ auth, users: [{ id: 1001, login: 'alice', password: 'alice-password' }], templates });
      try {
        expect(h.templateGit).not.toBeNull();
        const { url, root } = h.templateGit!;
        expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        expect(h.config.projectTemplates).toEqual([
          { id: 'haluworld', title: 'haluworld', description: 'Hello, world.', repo: `${url}/templates/haluworld.git` },
          { id: 'gone', title: 'Gone', description: 'Nothing there.', repo: `${url}/templates/gone.git`, branch: 'stable' },
        ]);
        expect(fs.existsSync(path.join(root, 'templates', 'haluworld.git', 'HEAD'))).toBe(true);
        expect(fs.existsSync(path.join(root, 'templates', 'gone.git'))).toBe(false);
        // a public clone works without credentials (git against the in-process server: never execFileSync, which would deadlock)
        const out = path.join(root, '..', `clone-${auth}`);
        await promisify(execFile)('git', ['clone', '--quiet', `${url}/templates/haluworld.git`, out], { env: { ...cleanEnv(root), GIT_TERMINAL_PROMPT: '0' } });
        expect(parseHlgYaml(fs.readFileSync(path.join(out, '.hlg'), 'utf8')).value.name).toBe('haluworld');
        const me = await (await h.signIn('alice')).get('/_/api/me');
        expect(me.json().projectTemplates).toEqual([
          { id: 'haluworld', title: 'haluworld', description: 'Hello, world.' },
          { id: 'gone', title: 'Gone', description: 'Nothing there.' },
        ]);
      } finally {
        await h.close();
      }
      expect(fs.existsSync(h.templateGit!.root)).toBe(false);
      expect(descendantProcesses().filter((p) => /halugraph-cloud|git http-backend/.test(p.args))).toEqual([]);
    }
    const plain = await startCloudHarness({ users: [{ id: 1001, login: 'alice' }] });
    try {
      expect(plain.templateGit).toBeNull();
      expect(plain.config.projectTemplates ?? []).toEqual([]);
    } finally {
      await plain.close();
    }
  }, 120_000);

  it('an explicit config.projectTemplates wins over the served ones (tests of odd URLs)', async () => {
    const own = [{ id: 'odd', title: 'Odd', description: 'An odd URL.', repo: 'http://127.0.0.1:1/templates/odd.git' }];
    const h = await startCloudHarness({ users: [{ id: 1001, login: 'alice' }], templates: [{ id: 'haluworld', title: 'haluworld', description: 'Hello.' }], config: { projectTemplates: own } });
    try {
      expect(h.config.projectTemplates).toEqual(own);
      expect(h.templateGit).not.toBeNull();
    } finally {
      await h.close();
    }
  }, 60_000);
});

describe.skipIf(linuxOnly)('the harness with auth: password — cloud mode is Linux-only (spec §13)', () => {
  it('has no GitHub at all, signs a user in with the password through the sign-in screen, and leaves nothing running', async () => {
    const h = await startCloudHarness({ auth: 'password', users: [{ id: 1, login: 'alice', password: 'alice-password' }, { id: 2, login: 'bob' }], admins: ['alice'] });
    try {
      expect(h.github).toBeNull();
      expect(h.config).toMatchObject({ auth: 'password', github: { apiUrl: 'https://github.invalid' } });
      expect(h.gateway.deps.secrets.githubClientSecret).toBeUndefined();
      const alice = await h.signIn('alice');
      expect(alice.cookie).toMatch(/^hlg_session=/);
      expect(alice.redirect).toBe('/alice/');
      const me = await alice.get('/_/api/me');
      expect(me.json()).toMatchObject({ auth: 'password', user: { login: 'alice', role: 'admin' }, workspace: { status: 'stopped' } });
      await expect(h.signIn('alice', 'wrong-password')).rejects.toThrow(/refused \(401\)/);
      await expect(h.signIn('bob')).rejects.toThrow(/no password for bob/);
      await expect(h.signIn('bob', 'anything-at-all')).rejects.toThrow(/refused \(401\)/);
      expect((await h.tryPassword('alice', 'alice-password', { ip: '192.0.2.1' })).status).toBe(200);
    } finally {
      await h.close();
    }
    expect(descendantProcesses().filter((p) => /halugraph-cloud|git http-backend/.test(p.args))).toEqual([]);
  }, 60_000);
});

describe('load-robust measurements', () => {
  it('retainedArrayBuffers counts the Buffers held, not the garbage left for the next GC', async () => {
    const base = await retainedArrayBuffers();
    for (let i = 0; i < 400; i++) Buffer.allocUnsafeSlow(64 * 1024).fill(1); // 25 MiB of garbage
    expect((await retainedArrayBuffers()) - base).toBeLessThan(4 * 1024 * 1024);
    const held = Array.from({ length: 160 }, () => Buffer.allocUnsafeSlow(64 * 1024).fill(2)); // 10 MiB held
    expect((await retainedArrayBuffers()) - base).toBeGreaterThan(9 * 1024 * 1024);
    expect(held).toHaveLength(160);
  });

  it('waitForStall: a blocked sender whose progress stops is stalled; one that reaches the limit is not', async () => {
    let n = 0;
    const moving = setInterval(() => n++, 1);
    const reached = await waitForStall({ progress: () => n, blocked: () => true, limit: 30, intervalMs: 5 });
    clearInterval(moving);
    expect(reached.stalled).toBe(false);
    expect(reached.progress).toBeGreaterThanOrEqual(30);
    expect(await waitForStall({ progress: () => 7, blocked: () => true, limit: 100, intervalMs: 1 })).toEqual({ stalled: true, progress: 7 });
    // not blocked (the stream does not wait for 'drain'): never a stall, only the timeout ends it
    expect(await waitForStall({ progress: () => 7, blocked: () => false, limit: 100, intervalMs: 1, timeoutMs: 50 })).toEqual({ stalled: false, progress: 7 });
  });
});

describe.skipIf(linuxOnly)('startPauseRelay — cloud mode is Linux-only (spec §13)', () => {
  it('relays both ways, holds the connection that sends the marker until released', async () => {
    const got: Buffer[] = [];
    const echo = net.createServer((s) => {
      s.on('data', (d) => {
        got.push(d);
        s.write(d);
      });
      s.on('error', () => {});
    });
    await new Promise<void>((r) => echo.listen(0, '127.0.0.1', () => r()));
    const relay = await startPauseRelay();
    relay.target = { host: '127.0.0.1', port: (echo.address() as net.AddressInfo).port };
    const c = net.connect(relay.port, '127.0.0.1');
    let back = '';
    c.on('data', (d) => (back += d.toString()));
    try {
      c.write('hello');
      await vi.waitFor(() => expect(back).toBe('hello'));
      const held = relay.holdOn('PUT /p/');
      c.write('xx PUT /p/x yy');
      await held;
      await vi.waitFor(() => expect(Buffer.concat(got).toString()).toBe('helloxx PUT /p/x yy'));
      c.write('after');
      await new Promise((r) => setTimeout(r, 50));
      expect(Buffer.concat(got).toString()).toBe('helloxx PUT /p/x yy');
      relay.release();
      await vi.waitFor(() => expect(Buffer.concat(got).toString()).toBe('helloxx PUT /p/x yyafter'));
      // a marker split across two writes is found too
      const again = relay.holdOn('MARK');
      c.write('..MA');
      await new Promise((r) => setTimeout(r, 20));
      c.write('RK..');
      await again;
      relay.release();
    } finally {
      c.destroy();
      await relay.close();
      await new Promise((r) => echo.close(r));
    }
  });
});
