import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { CloudConfig } from './contracts';
import {
  classifyDirectAnswer,
  defaultGatewayFromRoute,
  doctor,
  exitCodeOf,
  parseMeminfo,
  parseProbeOutput,
  probeWorkspace,
  runcVersionOk,
  prunePathsCover,
  realDoctorDeps,
  runDoctor,
  uidRangeProblems,
  versionAtLeast,
  type DoctorDeps,
  type FileInfo,
} from './doctor';
import { jsonLd, NOINDEX, OG_WARN_BYTES, PREVIEW_ROBOTS_TXT, robotsTxt, shareTags, SITE_TITLE, sitemapXml } from './gateway/site';
import { startFakeDocker, type FakeDocker } from './testing/fakeDocker';
import type { WsdCore } from './wsd/core';
import { createDockerClient } from './wsd/docker';
import { adminSocketPath } from './wsd/protocol';
import { recordingRunner } from './wsd/runner';
import { startWsd } from './wsd/server';

const LINUX = process.platform === 'linux';
const d = LINUX ? describe : describe.skip;
const GIB = 1024 ** 3;
const NOW = Date.UTC(2026, 9, 1, 12, 0, 0);

/** A PNG of `width` × `height` (a real IHDR, an IDAT of zero rows), padded with a tEXt chunk to about `bytes`. */
function png(width: number, height: number, bytes = 40_000): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const idat = zlib.deflateSync(Buffer.alloc((1 + width * 3) * 4));
  const head = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', idat)]);
  const pad = Math.max(0, bytes - head.length - 12 - 12);
  return Buffer.concat([head, chunk('tEXt', Buffer.concat([Buffer.from('Comment\0', 'latin1'), Buffer.alloc(Math.max(0, pad - 8), 0x20)])), chunk('IEND', Buffer.alloc(0))]);
}
const hash16 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex').slice(0, 16);
/** The release doctor runs from (`appRoot`), its og/ and the pictures release.sh installed there (spec §13.14). */
const APP = '/opt/halugraph/releases/0.7.0-abc1234';
const OG = `${APP}/og`;
const PNG1 = png(1200, 630, 171_000);
const PNG2 = png(2400, 1260, 430_000);
const P = 'https://halugraph.example';
const OG_URL = `${P}/_/og/editor-${hash16(PNG1)}.png`;
/** The landing page as the gateway writes it (the share tags and the JSON-LD of site.ts). */
function landingHtml(o: { ogUrl?: string | null; head?: string; body?: string } = {}): string {
  const ogUrl = o.ogUrl === undefined ? OG_URL : o.ogUrl;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${SITE_TITLE}</title>
${shareTags({ publicUrl: P, ogImageUrl: ogUrl, page: 'landing' })}
<script type="application/ld+json">${jsonLd({ publicUrl: P, version: '0.7.0', ogImageUrl: ogUrl })}</script>
<style>:root{color-scheme:dark light}</style>${o.head ?? ''}
</head>
<body><header class="top"><a class="brand" href="/">halugraph</a></header><main><h1>${SITE_TITLE}</h1>${ogUrl ? `<img class="shot" src="${ogUrl}" width="1200" height="630" alt="">` : ''}</main>${o.body ?? ''}</body>
</html>
`;
}
/** The og route's answer (spec §13.14): fetched twice by doctor, the second time from Cloudflare's cache. */
function ogAnswers(o: { bytes?: Buffer; headers?: Record<string, string>; second?: string; status?: number } = {}) {
  let n = 0;
  return () =>
    new Response(new Uint8Array(o.bytes ?? PNG1), {
      status: o.status ?? 200,
      headers: {
        'content-type': 'image/png',
        'cache-control': 'public, max-age=31536000, immutable',
        'cross-origin-resource-policy': 'cross-origin',
        'x-content-type-options': 'nosniff',
        'cf-cache-status': n++ === 0 ? 'MISS' : (o.second ?? 'HIT'),
        ...o.headers,
      },
    });
}
/** Cloudflare's managed robots.txt: its groups in front of ours (spec §13.14 "Lines Cloudflare adds"). */
const CLOUDFLARE_ROBOTS = `# As a condition of accessing this website, you agree to abide by the following content signals:
User-agent: *
Content-Signal: search=yes,ai-train=no
Allow: /

User-agent: GPTBot
Disallow: /

User-agent: ClaudeBot
Disallow: /

${robotsTxt({ publicUrl: P })}`;

describe('doctor rules (spec §13.4, §13.9)', () => {
  it('runc needs the November 2025 fixes', () => {
    for (const ok of ['1.2.8', '1.2.10', '1.3.3', '1.3.4', '1.4.0', 'v1.4.1', '2.0.0']) expect(runcVersionOk(ok), ok).toBe(true);
    for (const bad of ['1.2.7', '1.3.2', '1.1.15', '1.0.0', '', 'unknown', '0.9']) expect(runcVersionOk(bad), bad).toBe(false);
  });

  it('compares versions', () => {
    expect(versionAtLeast('27.3.1', '25.0.0')).toBe(true);
    expect(versionAtLeast('24.0.9', '25.0.0')).toBe(false);
    expect(versionAtLeast('1.47', '1.44')).toBe(true);
    expect(versionAtLeast('1.43', '1.44')).toBe(false);
    expect(versionAtLeast('x', '1.0')).toBe(false);
  });

  it('finds accounts and subuid ranges inside the workspace uid range', () => {
    const passwd = 'root:x:0:0::/root:/bin/bash\nskmp:x:1000:1000::/home/skmp:/bin/bash\nweird:x:2000050:1::/:/bin/false\n';
    const subuid = 'skmp:100000:65536\ndocker:1999990:20\n';
    expect(uidRangeProblems(2000000, 1000000, passwd, subuid)).toEqual(['/etc/passwd: weird has uid 2000050', '/etc/subuid: docker has 1999990–2000009']);
    expect(uidRangeProblems(5000000, 1000000, passwd, subuid)).toEqual([]);
  });

  it('updatedb.conf: PRUNEPATHS must cover the mount folder (or a folder above it)', () => {
    expect(prunePathsCover('PRUNEPATHS="/tmp /var/spool /media /srv/halugraph/mnt"\n', '/srv/halugraph/mnt')).toBe(true);
    expect(prunePathsCover('PRUNE_BIND_MOUNTS="yes"\nPRUNEPATHS="/tmp /srv/halugraph"\n', '/srv/halugraph/mnt')).toBe(true);
    expect(prunePathsCover('PRUNEPATHS="/tmp /srv/halugraph/mntx /srv/halugra"\n', '/srv/halugraph/mnt')).toBe(false);
    expect(prunePathsCover('# PRUNEPATHS="/srv/halugraph/mnt"\nPRUNEPATHS="/tmp"\n', '/srv/halugraph/mnt')).toBe(false);
    expect(prunePathsCover('', '/srv/halugraph/mnt')).toBe(false);
  });

  it('reads /proc/meminfo and /proc/net/route', () => {
    expect(parseMeminfo('MemTotal:       30000000 kB\nMemFree: 1 kB\nMemAvailable:   20000000 kB\n')).toEqual({ memTotal: 30000000 * 1024, memAvailable: 20000000 * 1024 });
    expect(parseMeminfo('')).toBeNull();
    const route = 'Iface\tDestination\tGateway\tFlags\nwlan0\t0001A8C0\t00000000\t0001\neth0\t00000000\t0101A8C0\t0003\n';
    expect(defaultGatewayFromRoute(route)).toBe('192.168.1.1');
    expect(defaultGatewayFromRoute('Iface\tDestination\tGateway\n')).toBeNull();
  });

  it('turns probe output into findings; anything malformed fails', () => {
    expect(parseProbeOutput('noise\n{"probe":[{"id":"CapEff is 0","ok":true,"detail":"0000000000000000"},{"id":"no route to another workspace","ok":false}]}\n')).toEqual([
      { id: 'probe:CapEff is 0', status: 'pass', title: 'probe workspace: CapEff is 0', detail: '0000000000000000' },
      { id: 'probe:no route to another workspace', status: 'fail', title: 'probe workspace: no route to another workspace', fix: expect.stringMatching(/isolated/) },
    ]);
    expect(parseProbeOutput('')[0].status).toBe('fail');
    expect(parseProbeOutput('{"probe":[}')[0].status).toBe('fail');
  });

  it('exit code: 1 on any failure, 2 on warnings only, else 0 (skips do not count)', () => {
    expect(exitCodeOf([{ id: 'a', status: 'pass', title: '' }, { id: 'b', status: 'skip', title: '' }])).toBe(0);
    expect(exitCodeOf([{ id: 'a', status: 'warn', title: '' }])).toBe(2);
    expect(exitCodeOf([{ id: 'a', status: 'warn', title: '' }, { id: 'b', status: 'fail', title: '' }])).toBe(1);
  });
});

d('halugraph-cloud doctor against fakes (cloud mode is Linux-only (spec §13))', () => {
  let fake: FakeDocker;
  let dir: string;
  let certs: Record<string, string>;
  const config = {
    publicUrl: 'https://halugraph.example',
    previewDomain: 'hlg-preview.example',
    previewSameSite: false,
    aclPath: '/etc/halugraph/acl.yaml',
    backend: 'docker',
    version: '0.7.0',
    insecureDev: false,
    github: { appId: 42, appSlug: 'halugraph', clientId: 'Iv23abc', apiUrl: 'https://api.github.example', webUrl: 'https://github.example', gitUrl: 'https://github.example' },
    docker: { runtime: 'runc', subnetPool: '10.213.0.0/16', dns: ['1.1.1.1'], slice: 'halugraph-ws.slice', uidBase: 2000000, codexSandbox: 'none', wsdSocket: '/run/halugraph-wsd/wsd.sock' },
    store: { images: '/var/lib/halugraph-store/images', mounts: '/srv/halugraph/mnt', preallocate: true, budgetGb: 600, overcommit: 2, hostMinFreeGb: 100 },
    firewall: { extraBlocked: [] },
    capacity: { maxRunningWorkspaces: 6, maxCommittedMemoryGb: 36, minMemAvailableGb: 3, maxConcurrentJobs: 2 },
    limitsMax: { quotaGb: 200, cpus: 8, memoryGb: 12, pids: 8192, maxProjects: 100, maxRunningProjects: 8 },
  } as unknown as CloudConfig;

  const cert = async (names: string[], days: number) => {
    const key = path.join(dir, `k${Object.keys(certs).length}.pem`);
    const crt = path.join(dir, `c${Object.keys(certs).length}.pem`);
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', String(days), '-subj', `/CN=${names[0]}`, '-addext', `subjectAltName=${names.map((n) => `DNS:${n}`).join(',')}`], { stdio: 'ignore' });
    return fsp.readFile(crt, 'utf8');
  };

  beforeAll(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-doctor-'));
    (config.docker as { wsdSocket: string }).wsdSocket = path.join(dir, 'run', 'wsd.sock');
    certs = {};
    certs['/etc/halugraph/tls/origin-halugraph.example.pem'] = await cert(['halugraph.example'], 365);
    certs['/etc/halugraph/tls/origin-hlg-preview.example.pem'] = await cert(['hlg-preview.example', '*.hlg-preview.example'], 365);
  });
  afterAll(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    fake = await startFakeDocker();
    fake.options.onAttach = (ctx) => {
      ctx.stdout(JSON.stringify({ probe: [{ id: 'CapEff is 0', ok: true }, { id: 'no route to another workspace', ok: true }] }) + '\n');
      setImmediate(() => ctx.exit(0));
    };
  });
  afterEach(async () => {
    await fake.close();
  });

  function deps(
    over: Partial<DoctorDeps> & { files?: Record<string, FileInfo | null>; texts?: Record<string, string | null>; bytes?: Record<string, Uint8Array | null>; responses?: Record<string, () => Response> } = {},
  ): DoctorDeps {
    const okFile: FileInfo = { uid: 0, mode: 0o100400, size: 10, isFile: true };
    const rootDir: FileInfo = { uid: 0, mode: 0o40700, size: 4096, isFile: false, isDir: true };
    const shared = (size: number): FileInfo => ({ uid: 0, mode: 0o100644, size, isFile: true });
    const files: Record<string, FileInfo | null> = {
      '/srv/halugraph': rootDir,
      '/srv/halugraph/mnt': rootDir,
      '/etc/halugraph/cloud.yaml': { uid: 0, mode: 0o100640, size: 100, isFile: true },
      '/etc/halugraph/credentials/github-client-secret': okFile,
      '/etc/halugraph/credentials/session-key': okFile,
      '/etc/halugraph/credentials/github-app-key': okFile,
      // the release and its editor screenshot (release.sh step 4b: root, 0644 in a 0755 folder)
      [APP]: { uid: 0, mode: 0o40755, size: 4096, isFile: false, isDir: true },
      [OG]: { uid: 0, mode: 0o40755, size: 4096, isFile: false, isDir: true },
      [`${OG}/editor.png`]: shared(PNG1.length),
      [`${OG}/editor@2x.png`]: shared(PNG2.length),
      [`${OG}/shot.json`]: shared(80),
      [`${OG}/source`]: shared(5),
      ...over.files,
    };
    const bytes: Record<string, Uint8Array | null> = { [`${OG}/editor.png`]: PNG1, [`${OG}/editor@2x.png`]: PNG2, ...over.bytes };
    const texts: Record<string, string | null> = {
      '/etc/halugraph/credentials/github-app-key': 'PEM',
      '/etc/halugraph/credentials/github-client-secret': 'secret\n',
      '/etc/passwd': 'root:x:0:0::/root:/bin/bash\n',
      '/etc/subuid': 'skmp:100000:65536\n',
      '/proc/meminfo': 'MemTotal: 30000000 kB\nMemAvailable: 20000000 kB\n',
      '/etc/updatedb.conf': 'PRUNE_BIND_MOUNTS="yes"\nPRUNEPATHS="/tmp /var/spool /media /srv/halugraph/mnt"\n',
      [`${OG}/source`]: 'shot\n',
      [`${OG}/shot.json`]: '{"scale":1,"fonts":[{"family":"DejaVu Sans","glyphs":72}],"png":{"width":1200,"height":630}}\n',
      ...certs,
      ...over.texts,
    };
    const responses: Record<string, () => Response> = {
      'https://github.example/login/oauth/access_token': () => Response.json({ error: 'bad_verification_code' }),
      'https://halugraph.example/_/health': () => Response.json({ ok: true, version: '0.7.0' }, { headers: { 'cf-ray': '8abc-AMS', 'cf-cache-status': 'DYNAMIC', 'x-robots-tag': NOINDEX } }),
      // the public pages (spec §13.14), through Cloudflare
      'https://halugraph.example/': () => new Response(landingHtml(), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'cf-cache-status': 'DYNAMIC' } }),
      'https://halugraph.example/robots.txt': () => new Response(robotsTxt({ publicUrl: P }), { headers: { 'content-type': 'text/plain; charset=utf-8', 'x-robots-tag': NOINDEX } }),
      'https://halugraph.example/sitemap.xml': () => new Response(sitemapXml({ publicUrl: P, ogImageUrl: OG_URL }), { headers: { 'content-type': 'application/xml; charset=utf-8', 'x-robots-tag': NOINDEX } }),
      [OG_URL]: ogAnswers(),
      // a random preview host: the gateway's "open this preview from halugraph" page (owner-only previews), its robots.txt
      preview: () => new Response('<!doctype html><title>Open this preview from halugraph</title>', { status: 401, headers: { 'content-type': 'text/html; charset=utf-8' } }),
      'preview-robots': () => new Response(PREVIEW_ROBOTS_TXT, { headers: { 'content-type': 'text/plain; charset=utf-8', 'x-robots-tag': NOINDEX } }),
      ...over.responses,
    };
    return {
      loadConfig: async () => config,
      checkAcl: async () => ({ error: null, users: 2 }),
      loadGatewaySecrets: async () => undefined,
      fileInfo: async (f) => (f in files ? files[f] : null),
      readText: async (f) => (f in texts ? texts[f] : null),
      statfs: async () => ({ bavail: (500 * GIB) / 4096, bsize: 4096 }),
      docker: () => createDockerClient(fake.socketPath),
      runner: recordingRunner((f) => (f === 'systemctl' ? { code: 0, stdout: 'LoadState=loaded\nMemoryMax=23622320128\nTasksMax=16384\n', stderr: '' } : undefined)),
      fetch: (async (url: string | URL) => {
        const u = String(url);
        const r =
          responses[u] ??
          (/^https:\/\/[a-z2-7]{16}\.hlg-preview\.example\/$/.test(u) ? responses.preview : /^https:\/\/[a-z2-7]{16}\.hlg-preview\.example\/robots\.txt$/.test(u) ? responses['preview-robots'] : null);
        if (!r) throw new Error(`unexpected fetch ${u}`);
        return r();
      }) as typeof fetch,
      readBytes: async (f, max) => (f in bytes && bytes[f] ? bytes[f]!.subarray(0, max) : null),
      appRoot: APP,
      githubApp: () => ({ appInfo: async () => ({ id: 42, slug: 'halugraph' }) }) as never,
      firewallCheck: async () => ({ ok: true, missing: [] }),
      wsdPing: async () => ({ version: '0.7.0', maintenance: [] }),
      allocatedBytes: async () => 300 * GIB,
      tlsWithoutClientCert: async () => 'refused',
      lanGateway: async () => '192.168.1.1',
      now: () => NOW,
      ...over,
    };
  }

  it('the Cloudflare-ranges vhost variant (Apache 403 to a direct request) passes the origin check, naming the variant', async () => {
    const r = await doctor(deps({ tlsWithoutClientCert: async () => 'forbidden' }), { configPath: '/etc/halugraph/cloud.yaml', probe: false });
    const aop = r.findings.find((f) => f.id === 'aop')!;
    expect(aop.status).toBe('pass');
    expect(aop.detail).toMatch(/Cloudflare's address ranges/);
    expect(aop.detail).toMatch(/halugraph-cf-ranges\.conf/);
  });

  it('classifyDirectAnswer: Apache\'s own 403 is the ranges refusal; any other answer (the gateway\'s JSON 403 included) is an answer', () => {
    expect(classifyDirectAnswer('HTTP/1.1 403 Forbidden\r\nContent-Type: text/html; charset=iso-8859-1\r\n\r\n<html>')).toBe('forbidden');
    expect(classifyDirectAnswer('HTTP/1.1 403 Forbidden\r\ncontent-type: application/json; charset=utf-8\r\n\r\n{}')).toBe('answered');
    expect(classifyDirectAnswer('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{}')).toBe('answered');
    expect(classifyDirectAnswer('HTTP/1.0 403 Forbidden\r\n\r\n')).toBe('forbidden');
    expect(classifyDirectAnswer('garbage')).toBe(null);
  });

  it('a preview domain equal to the public host is one certificate check, with both names', async () => {
    const r = await doctor(deps({ loadConfig: async () => ({ ...config, previewDomain: 'halugraph.example', previewSameSite: true }) }), { configPath: '/etc/halugraph/cloud.yaml', probe: false });
    expect(r.findings.filter((f) => f.id.startsWith('tls-'))).toHaveLength(1);
  });

  it('a healthy deployment passes everything (exit 0), with the facts of spec §13.12', async () => {
    const r = await doctor(deps(), { configPath: '/etc/halugraph/cloud.yaml', probe: true });
    const bad = r.findings.filter((f) => f.status === 'fail' || f.status === 'warn');
    expect(bad, JSON.stringify(bad)).toEqual([]);
    expect(r.exitCode).toBe(0);
    expect(r.findings.map((f) => f.id)).toEqual(
      expect.arrayContaining(['config', 'acl', 'cred:github-app-key', 'secrets', 'github-app', 'github-oauth', 'docker-version', 'runc', 'cgroups', 'apparmor', 'runtime', 'live-restore', 'uids', 'slice', 'firewall', 'maintenance', 'store', 'mounts', 'updatedb', 'memory', 'tls-public', 'tls-preview', 'aop', 'og-file', 'e2e-health', 'e2e-cache', 'e2e-preview', 'e2e-public', 'e2e-og', 'probe:CapEff is 0']),
    );
    // spec §13.12 / §13.14: the picture's facts (the fonts from og/shot.json, Cloudflare's cache on the second fetch)
    expect(r.facts.og).toEqual({ source: 'shot', bytes: PNG1.length, bytes2x: PNG2.length, fonts: [{ family: 'DejaVu Sans', glyphs: 72 }], cfCacheStatus: 'HIT' });
    expect(r.facts.docker).toMatchObject({ version: '27.3.1', runc: '1.2.8', cgroup: '2', defaultRuntime: 'runc', liveRestore: true });
    expect(r.facts.store).toEqual({ allocatedBytes: 300 * GIB, budgetBytes: 600 * GIB, hostFreeBytes: 500 * GIB });
    // the probe cleaned up after itself
    expect(fake.containers.size).toBe(0);
    expect(fake.networks.size).toBe(0);
  });

  it('every problem is a failure or a warning that names its fix', async () => {
    fake.options.info = { ...(await createDockerClient(fake.socketPath).info()), SwapLimit: false, LiveRestoreEnabled: false, SecurityOptions: ['name=seccomp,profile=builtin'], DefaultRuntime: 'nvidia' };
    fake.options.version = { Version: '24.0.7', ApiVersion: '1.43', Components: [{ Name: 'runc', Version: '1.1.12' }] };
    const r = await doctor(
      deps({
        files: {
          '/etc/halugraph/credentials/session-key': { uid: 1000, mode: 0o100644, size: 10, isFile: true },
          '/etc/halugraph/credentials/github-client-secret': null,
          // an older install's 0711: any host account could traverse into a mounted home
          '/srv/halugraph/mnt': { uid: 0, mode: 0o40711, size: 4096, isFile: false, isDir: true },
        },
        texts: {
          '/etc/passwd': 'x:x:2000001:1::/:/bin/sh\n',
          '/etc/halugraph/tls/origin-hlg-preview.example.pem': certs['/etc/halugraph/tls/origin-halugraph.example.pem'],
          '/etc/updatedb.conf': 'PRUNEPATHS="/tmp /var/spool"\n',
        },
        responses: { 'https://halugraph.example/_/health': () => Response.json({ ok: true, version: '0.6.0' }, { headers: { 'cf-cache-status': 'HIT' } }) },
        checkAcl: async () => ({ error: '/etc/halugraph/acl.yaml: writable by group or others (chmod 0640)' }),
        firewallCheck: async () => ({ ok: false, missing: ['iptables -N HLG-IN'] }),
        tlsWithoutClientCert: async () => 'answered',
        allocatedBytes: async () => 700 * GIB,
      }),
      { configPath: '/etc/halugraph/cloud.yaml', probe: false },
    );
    const by = Object.fromEntries(r.findings.map((f) => [f.id, f]));
    for (const id of ['acl', 'cred:session-key', 'cred:github-client-secret', 'docker-version', 'runc', 'cgroups', 'apparmor', 'uids', 'firewall', 'store', 'mounts', 'tls-preview', 'aop', 'e2e-cache']) {
      expect(by[id]?.status, id).toBe('fail');
      expect(by[id]?.fix, id).toBeTruthy();
    }
    for (const id of ['live-restore', 'default-runtime', 'e2e-health', 'updatedb']) expect(by[id]?.status, id).toBe('warn');
    expect(by.mounts.fix).toMatch(/chmod 0700 \/srv\/halugraph\/mnt/);
    expect(by.updatedb.fix).toMatch(/PRUNEPATHS/);
    expect(by.probe.status).toBe('skip');
    expect(r.exitCode).toBe(1);
  });

  it('warnings only → exit 2; an expiring certificate warns; a wrong App id fails', async () => {
    const soon = await cert(['halugraph.example'], 10);
    const r = await doctor(deps({ texts: { '/etc/halugraph/tls/origin-halugraph.example.pem': soon } }), { configPath: '/x', probe: false });
    expect(r.findings.find((f) => f.id === 'tls-public')?.status).toBe('warn');
    expect(r.exitCode).toBe(2);
    const wrong = await doctor(deps({ githubApp: () => ({ appInfo: async () => ({ id: 43, slug: 'halugraph' }) }) as never }), { configPath: '/x', probe: false });
    expect(wrong.findings.find((f) => f.id === 'github-app')?.status).toBe('fail');
    const creds = await doctor(deps({ responses: { 'https://github.example/login/oauth/access_token': () => Response.json({ error: 'incorrect_client_credentials' }) } }), { configPath: '/x', probe: false });
    expect(creds.findings.find((f) => f.id === 'github-oauth')?.status).toBe('fail');
  });

  it('the firewall is asked of wsd on admin.sock (its own snapshot of the rules); wsd not answering fails with the fix', async () => {
    const down = await doctor(deps({ firewallCheck: async () => Promise.reject(new Error('wsd is not reachable on /run/halugraph-wsd/admin.sock')) }), { configPath: '/x', probe: false });
    expect(down.findings.find((f) => f.id === 'firewall')).toMatchObject({ status: 'fail', fix: expect.stringMatching(/halugraph-wsd/) });
    // the real dependency talks to admin.sock next to docker.wsd_socket
    const calls: string[] = [];
    const admin = await startWsd({ socketPath: adminSocketPath(config.docker.wsdSocket), scope: 'admin', core: { firewallCheck: async () => (calls.push('firewallCheck'), { ok: false, missing: ['ip6tables -I DOCKER-USER 1 -i hlg+ -j DROP'] }) } as unknown as WsdCore });
    try {
      expect(await realDoctorDeps().firewallCheck(config)).toEqual({ ok: false, missing: ['ip6tables -I DOCKER-USER 1 -i hlg+ -j DROP'] });
      expect(calls).toEqual(['firewallCheck']);
    } finally {
      await admin.close();
    }
  });

  it("(round 6) volume maintenance under way (wsd's ping on admin.sock, right after the firewall check) warns: each row as #seq verb since, and not to reboot or power off now", async () => {
    const rows = [
      { seq: 7, verb: 'volume_shrink' as const, since: '2026-10-01T11:00:00.000Z', running: true },
      { seq: 12, verb: 'volume_check' as const, since: '2026-10-01T11:30:00.000Z', running: false },
    ];
    const busy = await doctor(deps({ wsdPing: async () => ({ version: '0.7.0', maintenance: rows }) }), { configPath: '/x', probe: false });
    const ids = busy.findings.map((f) => f.id);
    expect(ids.indexOf('maintenance')).toBe(ids.indexOf('firewall') + 1);
    const m = busy.findings.find((f) => f.id === 'maintenance')!;
    expect(m.status).toBe('warn');
    expect(m.detail).toContain('#7 volume_shrink since 2026-10-01T11:00:00.000Z');
    expect(m.detail).toContain('#12 volume_check since 2026-10-01T11:30:00.000Z (waiting for its lock)');
    expect(m.fix).toContain('do not reboot or power off the host now (systemd forces a shutdown after 30 min)');
    expect(busy.exitCode).toBe(2);
    expect(busy.facts.wsd).toEqual({ version: '0.7.0', maintenance: rows, stopping: false });
    let out = '';
    await runDoctor(['--no-probe', '--config', '/x'], deps({ wsdPing: async () => ({ version: '0.7.0', maintenance: rows }) }), (s) => (out += s));
    expect(out).toMatch(/^WARN  volume maintenance — .*#7 volume_shrink since 2026-10-01T11:00:00\.000Z/m);
    expect(out).toMatch(/fix: do not reboot or power off the host now \(systemd forces a shutdown after 30 min\)/);

    // wsd stopping (a crash, a stop) while it waits for that maintenance: the same warning, and it says so
    const stopping = await doctor(deps({ wsdPing: async () => ({ version: '0.7.0', maintenance: rows.slice(0, 1), stopping: true }) }), { configPath: '/x', probe: false });
    const s1 = stopping.findings.find((f) => f.id === 'maintenance')!;
    expect(s1.status).toBe('warn');
    expect(s1.detail).toMatch(/wsd is stopping/);
    expect(s1.detail).toContain('#7 volume_shrink since 2026-10-01T11:00:00.000Z');
    expect(s1.fix).toContain('do not reboot or power off the host now (systemd forces a shutdown after 30 min)');
    // stopping with nothing to wait for: still a warning (wsd is going away)
    const leaving = await doctor(deps({ wsdPing: async () => ({ version: '0.7.0', maintenance: [], stopping: true }) }), { configPath: '/x', probe: false });
    expect(leaving.findings.find((f) => f.id === 'maintenance')).toMatchObject({ status: 'warn', detail: expect.stringMatching(/wsd is stopping/), fix: expect.stringMatching(/halugraph-wsd/) });

    // nothing under way → pass
    const idle = await doctor(deps(), { configPath: '/x', probe: false });
    expect(idle.findings.find((f) => f.id === 'maintenance')?.status).toBe('pass');
    // a wsd that does not report its maintenance: doctor cannot tell — a warning, never a pass
    const old = await doctor(deps({ wsdPing: async () => ({ version: '0.6.0' }) }), { configPath: '/x', probe: false });
    expect(old.findings.find((f) => f.id === 'maintenance')).toMatchObject({ status: 'warn', fix: expect.stringMatching(/journalctl -u halugraph-wsd/) });
    // wsd not answering: the firewall check already fails with the fix; this one is skipped, not counted twice
    const down = await doctor(deps({ firewallCheck: async () => Promise.reject(new Error('wsd is not reachable')), wsdPing: async () => Promise.reject(new Error('wsd is not reachable')) }), { configPath: '/x', probe: false });
    expect(down.findings.find((f) => f.id === 'maintenance')).toMatchObject({ status: 'skip', detail: expect.stringMatching(/not reachable/) });
  });

  it("(round 6) the real dependency asks ping on admin.sock next to docker.wsd_socket: the rows, and stopping while wsd waits for them", async () => {
    const rows = [{ seq: 3, verb: 'volume_shrink' as const, since: '2026-10-01T10:00:00.000Z', running: true }];
    const admin = await startWsd({ socketPath: adminSocketPath(config.docker.wsdSocket), scope: 'admin', core: { ping: async () => ({ version: '0.7.0', maintenance: rows }) } as unknown as WsdCore });
    try {
      expect(await realDoctorDeps().wsdPing(config)).toEqual({ version: '0.7.0', maintenance: rows });
      await admin.pingOnly(); // (what serveWsd does when wsd stops: admin.sock answers ping only)
      expect(await realDoctorDeps().wsdPing(config)).toEqual({ version: '0.7.0', maintenance: rows, stopping: true });
      const r = await doctor({ ...deps(), wsdPing: realDoctorDeps().wsdPing }, { configPath: '/x', probe: false });
      expect(r.findings.find((f) => f.id === 'maintenance')).toMatchObject({ status: 'warn', detail: expect.stringContaining('#3 volume_shrink since 2026-10-01T10:00:00.000Z') });
    } finally {
      await admin.close();
    }
  });

  it('the uid range doctor checks is the whole range wsd accepts (uid_base … uid_base + 999,999)', async () => {
    const last = await doctor(deps({ texts: { '/etc/passwd': 'x:x:2999999:1::/:/bin/sh\n' } }), { configPath: '/x', probe: false });
    expect(last.findings.find((f) => f.id === 'uids')?.status).toBe('fail');
    const past = await doctor(deps({ texts: { '/etc/passwd': 'x:x:3000000:1::/:/bin/sh\n' } }), { configPath: '/x', probe: false });
    expect(past.findings.find((f) => f.id === 'uids')?.status).toBe('pass');
  });

  it('the mount folder: missing, a symlink, or not root 0700 fails; no updatedb.conf passes (no locate database)', async () => {
    for (const [label, info] of [
      ['missing', null],
      ['symlink', { uid: 0, mode: 0o120777, size: 1, isFile: false, isSymlink: true }],
      ['not root', { uid: 1000, mode: 0o40700, size: 4096, isFile: false, isDir: true }],
    ] as const) {
      const r = await doctor(deps({ files: { '/srv/halugraph/mnt': info as FileInfo | null } }), { configPath: '/x', probe: false });
      expect(r.findings.find((f) => f.id === 'mounts')?.status, label).toBe('fail');
    }
    const parent = await doctor(deps({ files: { '/srv/halugraph': { uid: 0, mode: 0o40755, size: 4096, isFile: false, isDir: true } } }), { configPath: '/x', probe: false });
    expect(parent.findings.find((f) => f.id === 'mounts')?.status).toBe('fail');
    const noLocate = await doctor(deps({ texts: { '/etc/updatedb.conf': null } }), { configPath: '/x', probe: false });
    expect(noLocate.findings.find((f) => f.id === 'updatedb')?.status).toBe('pass');
  });

  describe('auth: password (spec §13.3 Password sign-in: no GitHub App)', () => {
    const pwConfig = { ...config, auth: 'password', github: { appId: 0, appSlug: 'none', clientId: 'none', apiUrl: 'https://github.invalid', webUrl: 'https://github.invalid', gitUrl: 'https://github.invalid' } } as unknown as CloudConfig;
    const noGithub = () => ({
      loadConfig: async () => pwConfig,
      // the GitHub App's credentials are not needed (and not there)
      files: { '/etc/halugraph/credentials/github-client-secret': null, '/etc/halugraph/credentials/github-app-key': null },
      texts: { '/etc/halugraph/credentials/github-app-key': null, '/etc/halugraph/credentials/github-client-secret': null },
      // nothing may ask GitHub: the App is never built, the OAuth pair never probed
      githubApp: (() => {
        throw new Error('the GitHub App must not be used with auth: password');
      }) as never,
      responses: { 'https://github.example/login/oauth/access_token': () => Promise.reject(new Error('GitHub must not be asked')) as never },
    });

    it('skips the GitHub App and its credentials, and warns that password sign-in is for demos (exit 2)', async () => {
      const r = await doctor(deps({ ...noGithub(), checkAcl: async () => ({ error: null, users: 2, passwords: { missing: [], invalid: [] } }) }), { configPath: '/x', probe: false });
      const by = Object.fromEntries(r.findings.map((f) => [f.id, f]));
      for (const id of ['github-app', 'github-oauth', 'github-callback', 'cred:github-client-secret', 'cred:github-app-key']) {
        expect(by[id]?.status, id).toBe('skip');
        expect(by[id]?.detail, id).toMatch(/auth: password/);
      }
      expect(by['cred:session-key'].status).toBe('pass');
      expect(by.secrets.status).toBe('pass');
      expect(by.acl).toMatchObject({ status: 'pass', detail: '2 users' });
      expect(by['acl-passwords'].status).toBe('pass');
      expect(by.auth).toMatchObject({ status: 'warn', title: expect.stringMatching(/password sign-in/), detail: expect.stringMatching(/demos/), fix: expect.stringMatching(/auth: github/) });
      const bad = r.findings.filter((f) => f.status === 'fail' || (f.status === 'warn' && f.id !== 'auth'));
      expect(bad, JSON.stringify(bad)).toEqual([]);
      expect(r.exitCode).toBe(2);
    });

    it('every user needs a usable hash: one without warns (it cannot sign in), a malformed one fails — never printing a hash', async () => {
      const r = await doctor(
        deps({
          ...noGithub(),
          checkAcl: async () => ({ error: null, users: 3, passwords: { missing: ['bob', 'carol'], invalid: [{ login: 'dave', error: 'password: N must be a power of two from 16384 to 1048576' }] } }),
        }),
        { configPath: '/x', probe: false },
      );
      const f = r.findings.filter((x) => x.id === 'acl-passwords');
      expect(f).toHaveLength(2);
      const missing = f.find((x) => x.status === 'warn')!;
      expect(missing.detail).toMatch(/bob, carol/);
      expect(missing.fix).toMatch(/halugraph-cloud acl passwd bob/);
      const invalid = f.find((x) => x.status === 'fail')!;
      expect(invalid.detail).toMatch(/dave: password: N must be/);
      expect(invalid.fix).toMatch(/halugraph-cloud acl passwd dave/);
      expect(JSON.stringify(r.findings)).not.toMatch(/scrypt\$/);
      expect(r.exitCode).toBe(1);
    });

    it('the real checkAcl reads the password file: users without a hash are named, a malformed hash makes it invalid (never quoted)', async () => {
      const { hashPassword } = await import('./auth/passwords');
      const file = path.join(dir, 'acl pw ü.yaml');
      const hash = await hashPassword('alice-password', { n: 2 ** 14 });
      const real = { ...pwConfig, aclPath: file, insecureDev: true } as CloudConfig;
      await fsp.writeFile(file, `version: 1\nusers:\n  - login: alice\n    password: ${hash}\n    role: admin\n  - login: bob\n  - login: carol\n`, { mode: 0o600 });
      expect(await realDoctorDeps().checkAcl(real)).toEqual({ error: null, users: 3, passwords: { missing: ['bob', 'carol'], invalid: [] } });
      const broken = hash.replace('scrypt$16384$', 'scrypt$1000$');
      await fsp.writeFile(file, `version: 1\nusers:\n  - login: alice\n    password: ${broken}\n`, { mode: 0o600 });
      const r = await realDoctorDeps().checkAcl(real);
      expect(r.error).toMatch(/N must be a power of two/);
      expect(JSON.stringify(r)).not.toContain(broken.split('$')[4]);
      // a GitHub entry in a password file is the wrong kind: invalid
      await fsp.writeFile(file, 'version: 1\nusers:\n  - github: alice\n    id: 5\n', { mode: 0o600 });
      expect((await realDoctorDeps().checkAcl(real)).error).toMatch(/auth: password/);
      // and with auth: github the same file is read as GitHub entries (no password check)
      expect(await realDoctorDeps().checkAcl({ ...real, auth: 'github' } as CloudConfig)).toEqual({ error: null, users: 1 });
    });

    it('the real checkAcl reads the file with its kind: a password file readable by others fails as the gateway refuses it (a GitHub ACL may be 0644)', async () => {
      const { hashPassword } = await import('./auth/passwords');
      const file = path.join(dir, 'acl pw 0644 ü.yaml');
      const hash = await hashPassword('alice-password', { n: 2 ** 14 });
      const real = { ...pwConfig, aclPath: file, insecureDev: true } as CloudConfig;
      // e.g. the GitHub-mode ACL's 0644 kept after switching to auth: password, then filled with password entries
      await fsp.writeFile(file, `version: 1\nusers:\n  - login: alice\n    password: ${hash}\n`);
      await fsp.chmod(file, 0o644);
      const r = await realDoctorDeps().checkAcl(real);
      expect(r.error).toMatch(/readable by others.*chmod 0640/);
      expect(JSON.stringify(r)).not.toContain(hash.split('$')[5]);
      // doctor reports it as the ACL's failure, with the fix
      const report = await doctor(deps({ ...noGithub(), checkAcl: realDoctorDeps().checkAcl, loadConfig: async () => real }), { configPath: '/x', probe: false });
      expect(report.findings.find((f) => f.id === 'acl')).toMatchObject({ status: 'fail', detail: expect.stringMatching(/readable by others.*chmod 0640/) });
      expect(report.exitCode).toBe(1);
      // 0640 passes; a GitHub ACL at 0644 still passes with auth: github (only a password file must not be readable by others)
      await fsp.chmod(file, 0o640);
      expect((await realDoctorDeps().checkAcl(real)).error).toBeNull();
      await fsp.writeFile(file, 'version: 1\nusers:\n  - github: alice\n    id: 5\n');
      await fsp.chmod(file, 0o644);
      expect(await realDoctorDeps().checkAcl({ ...real, auth: 'github' } as CloudConfig)).toEqual({ error: null, users: 1 });
    });

    it('auth: github never runs the password check and does not warn about demos', async () => {
      const r = await doctor(deps({ checkAcl: async () => ({ error: null, users: 2 }) }), { configPath: '/x', probe: false });
      expect(r.findings.find((f) => f.id === 'acl-passwords')).toBeUndefined();
      expect(r.findings.find((f) => f.id === 'auth')).toBeUndefined();
    });
  });

  it('project_templates (spec §13.8): a placeholder repository fails the configuration check with the parser\'s message; a filled-in template is never contacted and no git runs', async () => {
    // the real loader on the shipped example (App client id filled in) with haluworld's repository turned into a placeholder
    const shipped = await fsp.readFile(path.join(__dirname, '..', '..', 'deploy', 'ornio', 'cloud.yaml'), 'utf8');
    const file = path.join(dir, 'cloud with placeholder.yaml');
    await fsp.writeFile(file, shipped.replace('Iv23…', 'Iv23liAbCdEf0123456789').replace('https://github.com/halugraph/haluworld.git', 'https://github.com/<owner>/haluworld.git'));
    const runner = recordingRunner();
    const r = await doctor(deps({ loadConfig: realDoctorDeps().loadConfig, runner }), { configPath: file, probe: false });
    expect(r.findings).toEqual([
      {
        id: 'config',
        status: 'fail',
        title: `configuration ${file}`,
        detail: `${file}: "project_templates[0].repo" (haluworld) still holds a placeholder (<…>): fill in the template repository's https:// URL, or delete the entry`,
        fix: expect.any(String),
      },
    ]);
    expect(r.exitCode).toBe(1);
    expect(runner.calls).toEqual([]);
    // filled in: every check runs, none of them fetches the template or runs git (doctor never contacts it)
    const fetched: string[] = [];
    const base = deps();
    const filled = { ...config, projectTemplates: [{ id: 'haluworld', title: 'haluworld', description: 'd', repo: 'https://templates.example/acme/haluworld.git' }] } as CloudConfig;
    const runner2 = recordingRunner((f) => (f === 'systemctl' ? { code: 0, stdout: 'LoadState=loaded\nMemoryMax=23622320128\nTasksMax=16384\n', stderr: '' } : undefined));
    const ok = await doctor(
      deps({
        loadConfig: async () => filled,
        runner: runner2,
        fetch: (async (url: string | URL, init?: RequestInit) => {
          fetched.push(String(url));
          return base.fetch(url, init);
        }) as typeof fetch,
      }),
      { configPath: '/etc/halugraph/cloud.yaml', probe: false },
    );
    expect(ok.findings.filter((f) => f.status === 'fail')).toEqual([]);
    expect(fetched.some((u) => u.includes('templates.example'))).toBe(false);
    expect(runner2.calls.map((c) => c.file)).not.toContain('git');
  });

  it('an invalid configuration stops early with exit 1', async () => {
    const r = await doctor(deps({ loadConfig: async () => Promise.reject(new Error('max_attachment_mb must be ≤ 95')) }), { configPath: '/x' });
    expect(r.findings).toEqual([{ id: 'config', status: 'fail', title: 'configuration /x', detail: 'max_attachment_mb must be ≤ 95', fix: expect.any(String) }]);
    expect(r.exitCode).toBe(1);
  });

  it('prints a report or --json, and returns the exit code', async () => {
    let out = '';
    expect(await runDoctor(['--no-probe', '--config', '/x'], deps(), (s) => (out += s))).toBe(0);
    expect(out).toMatch(/^PASS  configuration \/x/m);
    expect(out).toMatch(/passed, 0 warnings, 0 failures/);
    out = '';
    expect(await runDoctor(['--json', '--no-probe', '--slow'], deps({ tlsWithoutClientCert: async () => 'answered' }), (s) => (out += s))).toBe(1);
    const j = JSON.parse(out);
    expect(j.exitCode).toBe(1);
    expect(j.findings.find((f: { id: string }) => f.id === 'e2e-websocket').status).toBe('skip');
    expect(await runDoctor(['--bogus'], deps(), () => undefined)).toBe(1);
  });

  describe('the public pages and the editor screenshot (spec §13.14)', () => {
    const run = (over: Parameters<typeof deps>[0] = {}) => doctor(deps(over), { configPath: '/x', probe: false });
    const find = (r: Awaited<ReturnType<typeof doctor>>, id: string) => r.findings.find((f) => f.id === id)!;
    const FIX_OG = 'sudo sh /opt/halugraph/current/deploy/ornio/release.sh --og 0.7.0';

    it('og-file: the release\'s own shot passes, with its sizes, the 2× picture and the fonts in the detail', async () => {
      const r = await run();
      expect(find(r, 'og-file')).toMatchObject({ status: 'pass', detail: expect.stringMatching(/shot.*171\d{3} bytes.*2×.*DejaVu Sans/) });
    });

    it('og-file warns: past WhatsApp\'s 300 KB, a picture of an earlier release (naming it, with the --og fix), none, a missing file, no 2× picture', async () => {
      const heavy = png(1200, 630, OG_WARN_BYTES + 5000);
      const big = await run({ bytes: { [`${OG}/editor.png`]: heavy }, responses: { [`${P}/`]: () => new Response(landingHtml({ ogUrl: `${P}/_/og/editor-${hash16(heavy)}.png` })), [`${P}/_/og/editor-${hash16(heavy)}.png`]: ogAnswers({ bytes: heavy }) } });
      expect(find(big, 'og-file')).toMatchObject({ status: 'warn', detail: expect.stringMatching(new RegExp(`${heavy.length} bytes.*WhatsApp shows no picture above about 300 KB`)) });
      expect(big.exitCode).toBe(2);
      const previous = await run({ texts: { [`${OG}/source`]: 'previous 0.7.0-0ld0000\n' } });
      expect(find(previous, 'og-file')).toMatchObject({ status: 'warn', detail: expect.stringContaining("the screenshot is 0.7.0-0ld0000's: this release's screenshot step failed"), fix: expect.stringContaining(FIX_OG) });
      // the picture is still served: the end-to-end checks run
      expect(find(previous, 'e2e-og').status).toBe('pass');
      for (const [label, over] of [
        ['none', { texts: { [`${OG}/source`]: 'none\n' }, files: { [`${OG}/editor.png`]: null, [`${OG}/editor@2x.png`]: null }, bytes: { [`${OG}/editor.png`]: null, [`${OG}/editor@2x.png`]: null } }],
        ['missing file', { files: { [`${OG}/editor.png`]: null }, bytes: { [`${OG}/editor.png`]: null } }],
        ['no og/ at all (a release before the screenshot)', { files: { [OG]: null, [`${OG}/editor.png`]: null, [`${OG}/editor@2x.png`]: null, [`${OG}/source`]: null, [`${OG}/shot.json`]: null }, texts: { [`${OG}/source`]: null, [`${OG}/shot.json`]: null }, bytes: { [`${OG}/editor.png`]: null, [`${OG}/editor@2x.png`]: null } }],
        ['not 1200 × 630', { bytes: { [`${OG}/editor.png`]: png(1200, 600) } }],
      ] as const) {
        const r = await run({ ...over, responses: { [`${P}/`]: () => new Response(landingHtml({ ogUrl: null })) } });
        expect(find(r, 'og-file'), label).toMatchObject({ status: 'warn', detail: expect.stringMatching(/link previews and the landing page have no picture/), fix: expect.stringContaining(FIX_OG) });
        // no picture: nothing to fetch, the landing page without og:image passes
        expect(find(r, 'e2e-og'), label).toMatchObject({ status: 'skip', detail: expect.stringMatching(/og-file found no picture/) });
        expect(find(r, 'e2e-public').status, label).toBe('pass');
      }
      const no2x = await run({ files: { [`${OG}/editor@2x.png`]: null }, bytes: { [`${OG}/editor@2x.png`]: null } });
      expect(find(no2x, 'og-file')).toMatchObject({ status: 'warn', detail: expect.stringContaining('no editor@2x.png: high-density screens get the 1× picture'), fix: expect.stringContaining(FIX_OG) });
    });

    it('og-file fails on a wrong owner or mode: not root, writable by others, not readable by others (0600), an og/ others cannot enter (0700)', async () => {
      for (const [label, files] of [
        ['owner', { [`${OG}/editor.png`]: { uid: 1000, mode: 0o100644, size: PNG1.length, isFile: true } }],
        ['0666', { [`${OG}/editor.png`]: { uid: 0, mode: 0o100666, size: PNG1.length, isFile: true } }],
        ['0600', { [`${OG}/editor@2x.png`]: { uid: 0, mode: 0o100600, size: PNG2.length, isFile: true } }],
        ['og/ 0700', { [OG]: { uid: 0, mode: 0o40700, size: 4096, isFile: false, isDir: true } }],
        ['release folder 0700', { [APP]: { uid: 0, mode: 0o40700, size: 4096, isFile: false, isDir: true } }],
        ['a symlink', { [`${OG}/source`]: { uid: 0, mode: 0o120777, size: 9, isFile: false, isSymlink: true } }],
      ] as const) {
        const r = await run({ files: files as Record<string, FileInfo> });
        const f = find(r, 'og-file');
        expect(f.status, label).toBe('fail');
        expect(f.fix, label).toMatch(/chown -R root:root \/opt\/halugraph\/releases\/0\.7\.0-abc1234\/og.*chmod 0644/);
        expect(r.exitCode, label).toBe(1);
      }
    });

    it('e2e-public passes on the landing page, robots.txt, sitemap.xml and the private header of /_/health', async () => {
      const r = await run();
      expect(find(r, 'e2e-public')).toMatchObject({ status: 'pass' });
      expect(find(r, 'e2e-public').detail ?? '').not.toMatch(/did not write/);
    });

    it('e2e-public fails on an injected script, a /cdn-cgi/ reference, a missing or second JSON-LD block, an X-Robots-Tag on the landing page, a missing canonical, or a /_/health without one', async () => {
      const page = (html: string, headers: Record<string, string> = {}) => ({ [`${P}/`]: () => new Response(html, { headers: { 'content-type': 'text/html', ...headers } }) });
      for (const [label, responses, re] of [
        ['Rocket Loader', page(landingHtml({ head: '<script src="/cdn-cgi/scripts/7d0fa10a/cloudflare-static/rocket-loader.min.js" data-cf-settings="x" defer></script>' })), /script/],
        ['Web Analytics beacon', page(landingHtml({ body: `<script defer src='https://static.cloudflareinsights.com/beacon.min.js' data-cf-beacon='{"token":"x"}'></script>` })), /1 other <script>/],
        ['email obfuscation', page(landingHtml({ body: '<a href="/cdn-cgi/l/email-protection#abc">[email protected]</a>' })), /\/cdn-cgi\//],
        ['a second JSON-LD block', page(landingHtml({ head: '<script type="application/ld+json">{}</script>' })), /2 JSON-LD/],
        // spec §13.14: exactly one JSON-LD block — a gateway regression or a rewrite in front of it that strips it fails
        ['no JSON-LD block', page(landingHtml().replace(/<script type="application\/ld\+json">[^<]*<\/script>\n/, '')), /no JSON-LD block/],
        ['x-robots-tag on /', page(landingHtml(), { 'x-robots-tag': 'noindex' }), /X-Robots-Tag: noindex/],
        ['no canonical', page(landingHtml().replace(/<link rel="canonical"[^>]*>\n/, '')), /canonical/],
        ['a signed-in redirect', { [`${P}/`]: () => new Response(null, { status: 302, headers: { location: '/alice/' } }) }, /302/],
        ['/_/health without x-robots-tag', { [`${P}/_/health`]: () => Response.json({ ok: true, version: '0.7.0' }, { headers: { 'cf-ray': '8abc-AMS' } }) }, /\/_\/health .*X-Robots-Tag/],
        ['og:image of another form', page(landingHtml({ ogUrl: `${P}/_/og/editor.png` })), /og:image/],
        ['no og:image although a picture is installed', page(landingHtml({ ogUrl: null })), /og:image/],
        ['sitemap without the landing page', { [`${P}/sitemap.xml`]: () => new Response('<?xml version="1.0"?><urlset/>') }, /sitemap\.xml/],
      ] as const) {
        const r = await run({ responses });
        const f = find(r, 'e2e-public');
        expect(f.status, label).toBe('fail');
        expect(f.detail, label).toMatch(re);
        expect(f.fix, label).toBeTruthy();
      }
      const injected = await run({ responses: page(landingHtml({ body: '<script src="/cdn-cgi/x.js"></script>' })) });
      expect(find(injected, 'e2e-public').fix).toMatch(/Rocket Loader.*Zaraz/);
      // the fixture really has its one block: without the replacement the same page passes
      expect(landingHtml().match(/<script type="application\/ld\+json">/g)).toHaveLength(1);
      const stripped = await run({ responses: page(landingHtml().replace(/<script type="application\/ld\+json">[^<]*<\/script>\n/, '')) });
      expect(find(stripped, 'e2e-public').fix).toMatch(/the gateway answers it/);
    });

    it('e2e-public evaluates robots.txt (RFC 9309): Cloudflare\'s managed groups in front pass, named in the detail; a file that blocks the landing page or the picture, opens /_/api/me or lacks the Sitemap fails', async () => {
      const robots = (text: string) => ({ [`${P}/robots.txt`]: () => new Response(text, { headers: { 'content-type': 'text/plain' } }) });
      const cf = await run({ responses: robots(CLOUDFLARE_ROBOTS) });
      expect(find(cf, 'e2e-public')).toMatchObject({ status: 'pass', detail: expect.stringMatching(/lines the gateway did not write.*"User-agent: GPTBot"/) });
      for (const [label, text, re] of [
        ['Twitterbot blocked', `User-agent: Twitterbot\nDisallow: /\n\n${robotsTxt({ publicUrl: P })}`, /disallows \/ for Twitterbot/],
        ['the picture blocked', robotsTxt({ publicUrl: P }).replace('Allow: /_/og/\n', ''), /disallows the picture .* for \*/],
        ['/_/api/me open', 'User-agent: *\nAllow: /\n\nSitemap: https://halugraph.example/sitemap.xml\n', /allows \/_\/api\/me for \*/],
        ['everything blocked', 'User-agent: *\nDisallow: /\n', /disallows \/ for \*/],
        ['no Sitemap line', robotsTxt({ publicUrl: P }).replace(/Sitemap:.*\n/, ''), /Sitemap: https:\/\/halugraph\.example\/sitemap\.xml/],
        ['not found', '', /robots\.txt: HTTP 404/],
      ] as const) {
        const responses = label === 'not found' ? { [`${P}/robots.txt`]: () => new Response('nope', { status: 404 }) } : robots(text);
        const r = await run({ responses });
        expect(find(r, 'e2e-public').status, label).toBe('fail');
        expect(find(r, 'e2e-public').detail, label).toMatch(re);
      }
      // password mode: the gateway's own file has Allow: /_/signin — not an extra line
      const pw = await run({ loadConfig: async () => ({ ...config, auth: 'password' }) as CloudConfig, responses: robots(robotsTxt({ publicUrl: P, auth: 'password' })), checkAcl: async () => ({ error: null, users: 1, passwords: { missing: [], invalid: [] } }) });
      expect(find(pw, 'e2e-public').status).toBe('pass');
      expect(find(pw, 'e2e-public').detail ?? '').not.toMatch(/did not write/);
    });

    it('e2e-og: the landing page\'s og:image is an immutable 1200 × 630 PNG for any site, cached by Cloudflare on the second fetch', async () => {
      const ok = await run();
      expect(find(ok, 'e2e-og')).toMatchObject({ status: 'pass' });
      for (const [label, answers, re] of [
        ['text/html', ogAnswers({ headers: { 'content-type': 'text/html; charset=utf-8' } }), /content-type text\/html/],
        ['no immutable', ogAnswers({ headers: { 'cache-control': 'public, max-age=3600' } }), /immutable/],
        ['CORP same-origin', ogAnswers({ headers: { 'cross-origin-resource-policy': 'same-origin' } }), /cross-origin-resource-policy: same-origin/],
        ['x-robots-tag', ogAnswers({ headers: { 'x-robots-tag': 'noindex, nofollow' } }), /X-Robots-Tag/],
        ['1200 × 600', ogAnswers({ bytes: png(1200, 600) }), /1200 × 600/],
        ['404', ogAnswers({ status: 404 }), /HTTP 404/],
      ] as const) {
        const r = await run({ responses: { [OG_URL]: answers } });
        expect(find(r, 'e2e-og').status, label).toBe('fail');
        expect(find(r, 'e2e-og').detail, label).toMatch(re);
        expect(find(r, 'e2e-og').fix, label).toBeTruthy();
      }
      const miss = await run({ responses: { [OG_URL]: ogAnswers({ second: 'MISS' }) } });
      expect(find(miss, 'e2e-og')).toMatchObject({ status: 'warn', detail: expect.stringMatching(/not a Cloudflare HIT \(cf-cache-status: MISS\)/), fix: expect.stringMatching(/\/_\/og\/\*/) });
      expect(miss.facts.og).toMatchObject({ cfCacheStatus: 'MISS' });
      // the gateway serves another picture than this release holds (it was not restarted after release.sh --og)
      const other = png(1200, 630, 90_000);
      const otherUrl = `${P}/_/og/editor-${hash16(other)}.png`;
      const stale = await run({ responses: { [`${P}/`]: () => new Response(landingHtml({ ogUrl: otherUrl })), [otherUrl]: ogAnswers({ bytes: other }) } });
      expect(find(stale, 'e2e-og')).toMatchObject({ status: 'warn', detail: expect.stringMatching(/the gateway serves another picture than this release holds/), fix: expect.stringMatching(/systemctl restart halugraph-gateway\.service/) });
    });

    it('e2e-preview: a random preview host reaches the gateway (its 401) and its robots.txt disallows everything, also behind Cloudflare\'s managed robots.txt; a robots.txt that allows / fails', async () => {
      const ok = await run();
      expect(find(ok, 'e2e-preview')).toMatchObject({ status: 'pass' });
      // Cloudflare's managed robots.txt in the preview zone (on ornio the public host's zone): its Allow: / goes first,
      // and the gateway's Disallow: /* still wins — the setting is the owner's choice there too
      const managed = `User-agent: *\nContent-Signal: search=yes,ai-train=no\nAllow: /\n\nUser-agent: GPTBot\nDisallow: /\n\n`;
      const behindCloudflare = await run({ responses: { 'preview-robots': () => new Response(`${managed}${PREVIEW_ROBOTS_TXT}`) } });
      expect(find(behindCloudflare, 'e2e-preview')).toMatchObject({ status: 'pass' });
      // a file that opens previews: replaced by a rule in front of the gateway, or an older gateway's Disallow: / alone
      // behind the managed Allow: / (a tie, which Allow wins)
      for (const [label, text] of [
        ['replaced', 'User-agent: *\nAllow: /\n'],
        ['an older gateway behind Cloudflare', `${managed}User-agent: *\nDisallow: /\n`],
      ] as const) {
        const open = await run({ responses: { 'preview-robots': () => new Response(text) } });
        expect(find(open, 'e2e-preview'), label).toMatchObject({ status: 'fail', detail: expect.stringMatching(/robots\.txt allows \//), fix: expect.stringMatching(/restart halugraph-gateway\.service.*rule/) });
        expect(find(open, 'e2e-preview').fix, label).not.toMatch(/turn off Cloudflare's managed robots\.txt/);
      }
      const missing = await run({ responses: { 'preview-robots': () => new Response('not found', { status: 404 }) } });
      expect(find(missing, 'e2e-preview').status).toBe('fail');
      const elsewhere = await run({ responses: { preview: () => new Response('bad gateway', { status: 502 }) } });
      expect(find(elsewhere, 'e2e-preview')).toMatchObject({ status: 'fail', detail: 'HTTP 502' });
    });

    it('the real readBytes opens without following links and reads regular files only, at most maxBytes', async () => {
      const f = path.join(dir, 'og bytes ü.png');
      await fsp.writeFile(f, PNG1);
      const read = realDoctorDeps().readBytes!;
      expect(Buffer.from((await read(f, 10_000_000))!).equals(PNG1)).toBe(true);
      expect((await read(f, 24))!.length).toBe(24);
      const link = path.join(dir, 'og link.png');
      await fsp.symlink(f, link);
      expect(await read(link, 10_000_000)).toBeNull();
      expect(await read(dir, 10)).toBeNull();
      expect(await read(path.join(dir, 'missing.png'), 10)).toBeNull();
      expect(realDoctorDeps().appRoot).toBe(path.resolve(__dirname, '..', '..'));
    });
  });

  it('the probe workspace: two containers with the workspace options, test labels and uids, removed afterwards', async () => {
    const runDir = path.join(dir, 'probe-run');
    const findings = await probeWorkspace(createDockerClient(fake.socketPath), config, { lanGateway: async () => '192.168.1.1' }, { runDir, hostAddrs: ['203.0.113.7'], random: () => Buffer.from([0, 0, 0, 5]) });
    expect(findings.map((f) => f.status)).toEqual(['pass', 'pass']);
    const creates = fake.find('POST', /^\/containers\/create$/);
    expect(creates.map((c) => c.query.name)).toEqual(['hlg-ws-900005', 'hlg-ws-900006']);
    const [target, prober] = creates.map((c) => c.body as { User: string; Labels: Record<string, string>; Cmd: string[]; Env: string[] });
    expect(target.User).toBe('2900005:2900005');
    expect(prober.Labels['org.halugraph.test']).toBe('doctor-00000005');
    expect(prober.Cmd.slice(0, 2)).toEqual(['node', '-e']);
    expect(prober.Cmd.slice(3)).toEqual([expect.stringMatching(/^10\.213\./), '192.168.1.1', '203.0.113.7']);
    expect(prober.Env).toContain('HLG_EXPECT_UID=2900006');
    expect(fake.containers.size).toBe(0);
    expect(fake.networks.size).toBe(0);
    expect(await fsp.readdir(runDir)).toEqual([]);
  });
});
