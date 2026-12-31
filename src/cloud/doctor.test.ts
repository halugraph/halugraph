import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import fsp from 'node:fs/promises';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import zlib from 'node:zlib';
import type { AgentOffer } from '../shared/offeredAgents';
import type { AiPrice } from '../shared/halugraphAi';
import type { SignupFacts, SignupFactsResult } from './auth/access';
import { readBrandPack, type BrandPack } from './brandPack';
import { signupConfig } from './config';
import { SAMPLE_PACK } from './testing/samplePack';
import type { AiConfig, BlockedHostRow, CloudConfig } from './contracts';
import {
  brandAgentsFinding,
  ageText,
  classifyDirectAnswer,
  cspDirective,
  cspHashOf,
  defaultGatewayFromRoute,
  inlineScripts,
  doctor,
  exitCodeOf,
  parseMeminfo,
  parseProbeOutput,
  probeWorkspace,
  runcVersionOk,
  prunePathsCover,
  readBytesNoFollow,
  readGatewayFileNoFollow,
  realDoctorDeps,
  runDoctor,
  sitesBlocksProblem,
  sitesIndexSummary,
  tlsPeerProbe,
  treeBytesNoFollow,
  listDirNoFollow,
  netCapsNeeded,
  uidRangeProblems,
  versionAtLeast,
  ahostsV6Addresses,
  aiConfigFinding,
  aiControlLine,
  geminiKeyProblem,
  parseEtcGroup,
  parseEtcPasswd,
  procGroups,
  unixListeners,
  signupFindings,
  type AclEntrySummary,
  type SignupCheckInput,
  type DoctorDeps,
  type FileInfo,
  type Finding,
  type NetCapsNeeded,
} from './doctor';
import { jsonLd, NOINDEX, OG_WARN_BYTES, PREVIEW_ROBOTS_TXT, robotsTxt, shareTags, SITE_TITLE, sitemapXml } from './gateway/site';
import { checkedFeaturedText, featuredTextProblem } from './gateway/featuredFile';
import { featuredPage } from './gateway/featuredPage';
import type { FeaturedItem, FeaturedPin, SiteCard } from './contracts';
import { readDownloads, type DownloadsResult } from './gateway/downloads';
import { REALISTIC_PACKAGE_SIZES, testReleaseKey, writeTestDownloads } from './gateway/downloadsTestKit';
import { startFakeDocker, type FakeDocker } from './testing/fakeDocker';
import { passwdUserId, type WsdCore } from './wsd/core';
import { createDockerClient, LABEL_SEQ, LABEL_WORKSPACE, workspaceNetworkSpec } from './wsd/docker';
import { AI_CONTROL_SOCKET, encodeControlAnswer, parseControlRequest } from './ai/protocol';
import { adminSocketPath } from './wsd/protocol';
import { recordingRunner, type CommandResult } from './wsd/runner';
import { createShaper, NET_MODULES, uplinkNetnsOf, type ShapingTarget } from './wsd/shaping';
import { startWsd } from './wsd/server';
import { dockerSandboxes, FAKE_NIC_QDISC, fakeTc } from './wsd/testHost';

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
/** *(installers)* The release's verified downloads, as `readDownloads` returns them (spec §13.14 Downloads). */
const DL_FILES = [
  ['windows-setup', 'halugraph-0.7.0-abc1234-windows-setup.exe', 3_412_345],
  ['windows', 'halugraph-0.7.0-abc1234-windows.tar.gz', 3_356_789],
  ['macos', 'halugraph-0.7.0-abc1234-macos.tar.gz', 2_101_234],
  ['linux', 'halugraph-0.7.0-abc1234-linux.tar.gz', 2_098_765],
  ['install-sh', 'install.sh', 14_321],
] as const;
const DOWNLOADS_OK: DownloadsResult = {
  ok: true,
  downloads: {
    manifest: { schema: 1, seq: 1_791_012_345, release: '0.7.0-abc1234', version: '0.7.0', commit: 'abc1234', node: 22, files: DL_FILES.map(([kind, name, size]) => ({ kind, name, size, sha256: 'a'.repeat(64) })) },
    manifestBytes: Buffer.from('{}'),
    signatureBytes: Buffer.from('ed25519 …\n'),
    keyId: '0123456789abcdef',
    files: DL_FILES.map(([kind, name, size]) => ({ kind, name, size, sha256: 'a'.repeat(64), bytes: Buffer.alloc(0), path: `/_/dl/aaaaaaaaaaaaaaaa/${name}` })),
  },
};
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

  it('(featured, spec §13.16) inlineScripts: executable blocks (no type, a JavaScript type, module) apart from data blocks; src scripts and other tags skipped; an unclosed block ends the scan', () => {
    const page = [
      '<SCRIPT>a()</SCRIPT>',
      '<script type="module">b()</script>',
      "<script type='Text/JavaScript'>c()</script>",
      '<script type="application/ld+json">{"@type":"ItemList"}</script>',
      '<script type="text/plain">not run</script>',
      '<script src="/x.js"></script>',
      '<scripts>not a script</scripts>',
      '<script\ttype=module>d()</script>',
      '<script>e(',
    ].join('');
    expect(inlineScripts(page)).toEqual({ executable: ['a()', 'b()', 'c()', 'd()'], data: ['{"@type":"ItemList"}', 'not run'] });
    expect(inlineScripts('')).toEqual({ executable: [], data: [] });
    expect(cspHashOf('a()')).toBe(`'sha256-${createHash('sha256').update('a()').digest('base64')}'`);
    expect(cspDirective("default-src 'none'; Script-Src 'sha256-x' 'sha256-y'; frame-src https://a.example", 'script-src')).toEqual(["'sha256-x'", "'sha256-y'"]);
    expect(cspDirective("default-src 'none'", 'frame-src')).toEqual([]);
  });

  it('exit code: 1 on any failure, 2 on warnings only, else 0 (skips do not count)', () => {
    expect(exitCodeOf([{ id: 'a', status: 'pass', title: '' }, { id: 'b', status: 'skip', title: '' }])).toBe(0);
    expect(exitCodeOf([{ id: 'a', status: 'warn', title: '' }])).toBe(2);
    expect(exitCodeOf([{ id: 'a', status: 'warn', title: '' }, { id: 'b', status: 'fail', title: '' }])).toBe(1);
  });

  it("(spec §13.4) netCapsNeeded: a direction is capped by cloud.yaml's limits, any ACL override or a running workspace network's labels — never by limits_max", () => {
    const net = (o: Partial<ShapingTarget>): ShapingTarget => ({ seq: 7, bridge: 'hlg7', hostAddress: '10.213.0.113', ...o });
    expect(netCapsNeeded({ limits: { netDownMbit: 100 }, aclEntries: [], networks: [] })).toEqual({ down: true, up: false });
    expect(netCapsNeeded({ limits: { netUpMbit: 20 }, aclEntries: [], networks: [] })).toEqual({ down: false, up: true });
    expect(netCapsNeeded({ limits: { netDownMbit: 100, netUpMbit: 20 }, aclEntries: null, networks: null })).toEqual({ down: true, up: true });
    // an ACL override alone (newly: before, ACL-only caps were missed)
    expect(netCapsNeeded({ limits: {}, aclEntries: [{ login: 'alice', kind: 'github', id: 5, netUpMbit: 20 }, { login: 'bob', kind: 'github' }], networks: [] })).toEqual({ down: false, up: true });
    expect(netCapsNeeded({ limits: {}, aclEntries: [{ login: 'carol', kind: 'password', netDownMbit: 30 }], networks: [] })).toEqual({ down: true, up: false });
    // a running workspace network labelled with a cap (started while one was configured)
    expect(netCapsNeeded({ limits: {}, aclEntries: [], networks: [net({}), net({ seq: 8, bridge: 'hlg8', upMbit: 20 })] })).toEqual({ down: false, up: true });
    expect(netCapsNeeded({ limits: {}, aclEntries: [], networks: [net({ downMbit: 100 })] })).toEqual({ down: true, up: false });
    // limits_max alone is never a cap (parseCloudConfig always fills it: 1000 / 500)
    const onlyMax = { limits: {}, limitsMax: { netDownMbit: 1000, netUpMbit: 500 }, aclEntries: [{ login: 'alice', kind: 'github' as const }], networks: [net({})] };
    expect(netCapsNeeded(onlyMax)).toEqual({ down: false, up: false });
    // an ACL that failed its check (null) contributes nothing (the acl finding fails already); a config without limits
    expect(netCapsNeeded({ limits: {}, aclEntries: null, networks: null })).toEqual({ down: false, up: false });
    expect(netCapsNeeded({ aclEntries: null, networks: [net({})] })).toEqual({ down: false, up: false });
  });
});

/** *(halugraph AI, spec §13.17)* Google's two price periods of Gemini 3.8 Flash (pico-USD per token). */
const P2026: AiPrice = { model: 'gemini-3.8-flash', from: '2026-09-02', inputPico: 750_000, outputPico: 3_750_000, cachedInputPico: 75_000, audioInputPico: 750_000 };
const P2027: AiPrice = { model: 'gemini-3.8-flash', from: '2027-01-01', inputPico: 1_500_000, outputPico: 7_500_000, cachedInputPico: 150_000, audioInputPico: 1_500_000 };
const AI_ON: AiConfig = {
  access: 'everyone',
  dailyBudgetMicroUsd: 5_000_000,
  totalBudgetMicroUsd: 15_000_000,
  model: 'gemini-3.8-flash',
  thinking: 'medium',
  upstreamIp: 'ipv6',
  prices: [P2026, P2027],
  maxOutputTokens: 32_000,
  contextTokens: 1_048_576,
  maxRequestBytes: 50 * 1024 * 1024,
  concurrencyPerUser: 4,
  concurrencyTotal: 12,
};
/** /proc/net/unix as Linux prints it (the real one of ornio is still to record, spec §13.12): listeners have flag 00010000. */
const NET_UNIX_HEAD = 'Num       RefCount Protocol Flags    Type St Inode Path\n';
const unixRow = (path: string, o: { flags?: string; type?: string; st?: string; inode?: number } = {}) => `0000000000000000: 00000002 00000000 ${o.flags ?? '00010000'} ${o.type ?? '0001'} ${o.st ?? '01'} ${o.inode ?? 88123}${path ? ` ${path}` : ''}\n`;
/** glibc's getent ahostsv6: AI_V4MAPPED, so a name without AAAA answers with ::ffff: addresses. */
const GETENT_V6 = '2a00:1450:4001:82f::200a STREAM generativelanguage.googleapis.com\n2a00:1450:4001:82f::200a DGRAM  \n2a00:1450:4001:82f::200a RAW    \n2a00:1450:4001:830::200a STREAM \n2a00:1450:4001:830::200a DGRAM  \n2a00:1450:4001:830::200a RAW    \n';
const GETENT_MAPPED = '::ffff:142.250.185.74 STREAM generativelanguage.googleapis.com\n::ffff:142.250.185.74 DGRAM  \n::ffff:142.250.185.74 RAW    \n';

describe('halugraph AI rules (spec §13.17 doctor; pure: every OS)', () => {
  it('unixListeners: the paths of listening stream sockets in /proc/net/unix (a path may hold a space; connected, datagram and unnamed sockets are not listeners)', () => {
    const text =
      NET_UNIX_HEAD +
      unixRow('/run/systemd/private') +
      unixRow('/run/halugraph-wsd/ws/7/ai/gemini.sock') +
      // a connection accepted on it: not a listener
      unixRow('/run/halugraph-wsd/ws/7/ai/gemini.sock', { flags: '00000000', st: '03', inode: 88200 }) +
      unixRow('/run/halugraph-wsd/ws/8/ai/gemini.sock', { flags: '00000000', st: '03' }) +
      unixRow('/run/systemd/notify', { flags: '00000000', type: '0002' }) +
      unixRow('/tmp/with space.sock') +
      unixRow('@/tmp/.X11-unix/X0') +
      unixRow('', { flags: '00000000', st: '03' }) +
      'garbage line\n';
    expect([...unixListeners(text)].sort()).toEqual(['/run/halugraph-wsd/ws/7/ai/gemini.sock', '/run/systemd/private', '/tmp/with space.sock', '@/tmp/.X11-unix/X0']);
    expect(unixListeners('').size).toBe(0);
  });

  it('parseEtcGroup / parseEtcPasswd / procGroups: the fields doctor reads (comments, blank and broken lines skipped)', () => {
    const group = parseEtcGroup('root:x:0:\n# a comment\n\ndocker:x:999:skmp,halugraph\nhalugraph:x:998:\nhalugraph-ai:x:997:halugraph\nbroken\nbad:x:notanumber:\n');
    expect(group.get('halugraph-ai')).toEqual({ gid: 997, members: ['halugraph'] });
    expect(group.get('halugraph')).toEqual({ gid: 998, members: [] });
    expect(group.get('docker')).toEqual({ gid: 999, members: ['skmp', 'halugraph'] });
    expect(group.has('broken') || group.has('bad')).toBe(false);
    const passwd = parseEtcPasswd('root:x:0:0:root:/root:/bin/bash\nhalugraph-ai:x:997:997::/var/lib/halugraph-ai:/usr/sbin/nologin\nbad:x:a:b::/:/bin/false\n');
    expect(passwd.get('halugraph-ai')).toEqual({ uid: 997, gid: 997 });
    expect(passwd.has('bad')).toBe(false);
    // as getpwnam and wsd read it (wsd/core.ts passwdUserId): the first line of a name wins; seven fields
    const twice = 'halugraph-ai:x:998:998::/:/usr/sbin/nologin\nhalugraph-ai:x:997:997::/:/usr/sbin/nologin\n';
    expect(parseEtcPasswd(twice).get('halugraph-ai')).toEqual({ uid: 998, gid: 998 });
    expect(passwdUserId(twice, 'halugraph-ai')).toBe(998);
    expect(parseEtcPasswd('halugraph-ai:x:998:998\n').has('halugraph-ai')).toBe(false);
    expect(procGroups('Name:\tnode\nUid:\t998\t998\t998\t998\nGid:\t998\t998\t998\t998\nGroups:\t997 998 \nNStgid:\t1234\n')).toEqual([997, 998]);
    expect(procGroups('Name:\tnode\nGroups:\t\n')).toEqual([]);
    expect(procGroups('Name:\tnode\n')).toBeNull();
  });

  it('ahostsV6Addresses: real IPv6 addresses only — glibc maps an IPv4-only name to ::ffff: addresses, which are no route to Google over IPv6', () => {
    expect(ahostsV6Addresses(GETENT_V6)).toEqual(['2a00:1450:4001:82f::200a', '2a00:1450:4001:830::200a']);
    expect(ahostsV6Addresses(GETENT_MAPPED)).toEqual([]);
    expect(ahostsV6Addresses('::FFFF:8.8.8.8 STREAM x\n')).toEqual([]);
    expect(ahostsV6Addresses('')).toEqual([]);
    expect(ahostsV6Addresses('not-an-address STREAM x\n142.250.185.74 STREAM x\n')).toEqual([]);
  });

  it('geminiKeyProblem: the rules of the broker (spec §13.17 Secrets and environment) — trimmed; empty, a control character or more than 512 bytes — never quoting the key', () => {
    const b = (s: string) => new TextEncoder().encode(s);
    expect(geminiKeyProblem(b('AIzaSyA-not-a-real-key-0123456789abcdef\n'))).toBeNull();
    expect(geminiKeyProblem(b(`${'k'.repeat(512)}\n`))).toBeNull();
    expect(geminiKeyProblem(b(''))).toBe('is empty');
    expect(geminiKeyProblem(b(' \n\t\n'))).toBe('is empty');
    expect(geminiKeyProblem(b('AIza\u0007key'))).toBe('holds a control character');
    expect(geminiKeyProblem(b('AIza\nsecond line'))).toBe('holds a control character');
    expect(geminiKeyProblem(b('AIza\u007fkey'))).toBe('holds a control character');
    // the broker's own rule (aiKey.ts googleKeyProblem): a C1 control character too
    expect(geminiKeyProblem(b('AIza\u0085key'))).toBe('holds a control character');
    expect(geminiKeyProblem(b('k'.repeat(513)))).toBe('has more than 512 bytes');
    // bytes, not characters
    expect(geminiKeyProblem(b('é'.repeat(257)))).toBe('has more than 512 bytes');
  });

  describe('aiConfigFinding (ai-config)', () => {
    const NOW_AI = Date.UTC(2026, 9, 1, 12, 0, 0);
    const day = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
    it('on: model, thinking, access, the budgets, today\'s price and upstream_ip', () => {
      expect(aiConfigFinding(AI_ON, { now: NOW_AI, runtime: 'runc' })).toEqual({
        status: 'pass',
        detail: "gemini-3.8-flash, thinking medium, access everyone; $5.00 per user and $15.00 in all per UTC day; today's price (from 2026-09-02): $0.75 input, $3.75 output, $0.075 cached input per 1M tokens; upstream_ip ipv6",
      });
      expect(aiConfigFinding(AI_ON, { now: day('2027-01-01'), runtime: 'runc' }).detail).toContain("today's price (from 2027-01-01): $1.50 input, $7.50 output, $0.15 cached input per 1M tokens");
    });
    describe('several models', () => {
      const HELIUM = { ...P2026, model: 'gemini-helium', from: '2026-12-18', inputPico: 1_500_000, outputPico: 7_500_000, audioInputPico: 1_500_000 };
      const CARBON = { ...P2026, model: 'gemini-4-carbon', from: '2026-12-01', inputPico: 4_000_000, outputPico: 20_000_000, cachedInputPico: 200_000, audioInputPico: 4_000_000 };
      const TWO: AiConfig = { ...AI_ON, model: 'gemini-helium', models: [{ model: 'gemini-helium', thinking: 'medium' }, { model: 'gemini-4-carbon', thinking: 'high' }], prices: [CARBON, HELIUM] };
      const at = (ai: AiConfig, iso: string) => aiConfigFinding(ai, { now: day(iso), runtime: 'runc' });

      it('each with its thinking and price', () => {
        expect(at({ ...TWO, prices: [CARBON, HELIUM, { ...HELIUM, from: '2027-01-12', cacheWritePico: 1_875_000 }, { ...CARBON, from: '2027-01-12', cacheWritePico: 5_000_000 }] }, '2026-12-30')).toEqual({
          status: 'pass',
          detail:
            "gemini-helium, thinking medium, today's price (from 2026-12-18): $1.50 input, $7.50 output, $0.075 cached input per 1M tokens; gemini-4-carbon, thinking high, today's price (from 2026-12-01): $4.00 input, $20.00 output, $0.20 cached input per 1M tokens; access everyone; $5.00 per user and $15.00 in all per UTC day; upstream_ip ipv6",
        });
      });
      it('one without a price today warns, none fails', () => {
        const some = at(TWO, '2026-12-10');
        expect(some).toMatchObject({ status: 'warn', detail: expect.stringContaining('gemini-helium has no price on 2026-12-10: it is not offered') });
        expect(at(TWO, '2026-11-01')).toMatchObject({ status: 'fail', detail: expect.stringMatching(/^no price for any of gemini-helium, gemini-4-carbon on 2026-11-01: halugraph AI is off/) });
      });
      const W_HELIUM = { ...HELIUM, from: '2027-01-12', cacheWritePico: 1_875_000 };
      const W_CARBON = { ...CARBON, from: '2027-01-12', cacheWritePico: 5_000_000 };
      const READY: AiConfig = { ...TWO, prices: [CARBON, W_CARBON, HELIUM, W_HELIUM] };
      it('from 2027-01-12 a Gemini 4 price without cache_write warns, Gemini Helium included; 3.8 Flash never', () => {
        const f = at(TWO, '2027-01-12');
        expect(f).toMatchObject({ status: 'warn', fix: expect.stringContaining("Google's input price as input and 1.25 times that as cache_write") });
        expect(f.detail).toContain('on all Gemini 4 models, Gemini Helium included, from 2027-01-12: the meter counts too little for gemini-helium and gemini-4-carbon');
        const one = at({ ...TWO, prices: [CARBON, HELIUM, W_HELIUM] }, '2027-01-12');
        expect(one.detail).toContain('the meter counts too little for gemini-4-carbon');
        expect(one.detail).toContain('$0.075 cached input, $1.875 cache write per 1M tokens');
        expect(at(READY, '2027-01-12').status).toBe('pass');
        for (const day of ['2027-01-11', '2027-01-12']) expect(at(AI_ON, day).status).toBe('pass');
      });
      it('a cache_write below 1.25 times input warns; exactly that, or a rounded one, does not', () => {
        for (const cacheWritePico of [1_500_000, 187_500, 1_874_999]) {
          const f = at({ ...READY, prices: [CARBON, W_CARBON, { ...W_HELIUM, cacheWritePico }] }, '2027-01-12');
          expect(f).toMatchObject({ status: 'warn', detail: expect.stringContaining('the meter counts too little for gemini-helium') });
        }
        // 1.25 x 1 500 001 has a fraction no price in cloud.yaml can hold
        expect(at({ ...READY, prices: [CARBON, W_CARBON, { ...W_HELIUM, inputPico: 1_500_001, cacheWritePico: 1_875_001 }] }, '2027-01-12').status).toBe('pass');
      });
      it('before that day the price of that day is checked, so the entry is not forgotten', () => {
        expect(at(READY, '2026-12-30').status).toBe('pass');
        const f = at(TWO, '2026-12-30');
        expect(f).toMatchObject({ status: 'warn', fix: expect.stringContaining('from 2027-01-12') });
        expect(f.detail).toContain('from 2027-01-12: the meter will count too little for gemini-helium and gemini-4-carbon');
      });
      it('a thinking level Google does not document for the model warns; a model it does not know is not checked', () => {
        const f = at({ ...TWO, models: [TWO.models![0], { model: 'gemini-4-carbon', thinking: 'xhigh' }] }, '2026-12-30');
        expect(f).toMatchObject({ status: 'warn', detail: expect.stringContaining("gemini-4-carbon has no thinking level xhigh (low, medium, high; Google's documentation, read 2026-12-30)") });
        expect(at({ ...AI_ON, model: 'gemini-9', thinking: 'xhigh', prices: [{ ...P2026, model: 'gemini-9' }] }, '2026-10-01').status).toBe('pass');
      });
      it('a per-user budget below a model\'s smallest request warns: it can never start', () => {
        const f = at({ ...TWO, dailyBudgetMicroUsd: 500_000 }, '2026-12-30');
        expect(f).toMatchObject({ status: 'warn', detail: expect.stringContaining('daily_usd_per_user ($0.50) is below the smallest request of gemini-4-carbon ($0.66): it can never start') });
        expect(f.detail).not.toContain('smallest request of gemini-helium');
      });
    });
    it('daily_usd_per_user: 0 → skip (off for everyone)', () => {
      expect(aiConfigFinding({ ...AI_ON, dailyBudgetMicroUsd: 0 }, { now: NOW_AI, runtime: 'runc' })).toEqual({ status: 'skip', detail: 'halugraph AI is off for everyone (daily_usd_per_user: 0)' });
    });
    it('no price for the model today → fail (the broker is off), also when only another model has one', () => {
      for (const prices of [[P2027], [], [{ ...P2026, model: 'gemini-3-pro-preview' }]]) {
        const f = aiConfigFinding({ ...AI_ON, prices }, { now: NOW_AI, runtime: 'runc' });
        expect(f.status).toBe('fail');
        expect(f.detail).toMatch(/^no price for gemini-3\.8-flash on 2026-10-01/);
        expect(f.fix).toMatch(/add a prices entry \(the owner confirms Google's prices\)/);
      }
    });
    it('warns: a per-user budget above the total, the newest price older than 365 days, gVisor (runsc)', () => {
      const over = aiConfigFinding({ ...AI_ON, dailyBudgetMicroUsd: 20_000_000 }, { now: NOW_AI, runtime: 'runc' });
      expect(over.status).toBe('warn');
      expect(over.detail).toContain('daily_usd_per_user ($20.00) is above daily_usd_total ($15.00)');
      const runsc = aiConfigFinding(AI_ON, { now: NOW_AI, runtime: 'runsc' });
      expect(runsc.status).toBe('warn');
      expect(runsc.detail).toContain('docker.runtime: runsc');
      expect(runsc.fix).toContain('halugraph AI needs runc, or runsc with --host-uds=open');
      // one period, from 2026-09-02: 365 days later is fine, 366 days later warns
      const one = { ...AI_ON, prices: [P2026] };
      expect(aiConfigFinding(one, { now: day('2027-09-02') + 3_600_000, runtime: 'runc' }).status).toBe('pass');
      const stale = aiConfigFinding(one, { now: day('2027-09-03') + 3_600_000, runtime: 'runc' });
      expect(stale.status).toBe('warn');
      expect(stale.detail).toContain('the newest gemini-3.8-flash price is from 2026-09-02, 366 days ago');
      expect(stale.fix).toMatch(/pricing page/);
      // a newer period listed (even one still to come) is no stale price
      expect(aiConfigFinding(AI_ON, { now: day('2027-10-01'), runtime: 'runc' }).status).toBe('pass');
      // all three at once: one finding, every detail and fix
      const all = aiConfigFinding({ ...one, dailyBudgetMicroUsd: 20_000_000 }, { now: day('2028-01-01'), runtime: 'runsc' });
      expect(all.status).toBe('warn');
      expect(all.detail.split('; ').length).toBeGreaterThanOrEqual(6);
      expect(all.fix).toMatch(/daily_usd_per_user[\s\S]*pricing page[\s\S]*--host-uds=open/);
    });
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
    // as loadConfig gives it: limits_max always has the network defaults (1000 / 500), which are no cap (spec §13.9)
    limitsMax: { quotaGb: 200, cpus: 8, memoryGb: 12, pids: 8192, maxProjects: 100, maxRunningProjects: 8, netDownMbit: 1000, netUpMbit: 500 },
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
    // tc / ip / nsenter: a host whose bridges Docker made (the probe's) and whose namespaces are the fake Engine's
    // running containers (dockerSandboxes), so the probe's network limits install and check both trees
    const tcHost = fakeTc({ bridges: /^hlg[0-9]+$/, sandboxes: dockerSandboxes(fake) });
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
      // (spec §13.4) the kernel's default: the host forwards no source-routed packet
      '/proc/sys/net/ipv4/conf/all/accept_source_route': '0\n',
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
      runner: recordingRunner((f, a) => (f === 'systemctl' ? { code: 0, stdout: 'LoadState=loaded\nMemoryMax=23622320128\nTasksMax=16384\n', stderr: '' } : f === 'tc' || f === 'ip' || f === 'nsenter' ? tcHost.runner.run(f, a) : undefined)),
      netnsIdentity: tcHost.identity,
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
      readDownloads: async () => DOWNLOADS_OK,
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
    expect(r.findings.filter((f) => f.id.startsWith('tls-') && f.status !== 'skip').map((f) => f.id)).toEqual(['tls-public']);
  });

  it('a healthy deployment passes everything (exit 0), with the facts of spec §13.12', async () => {
    const r = await doctor(deps(), { configPath: '/etc/halugraph/cloud.yaml', probe: true });
    const bad = r.findings.filter((f) => f.status === 'fail' || f.status === 'warn');
    expect(bad, JSON.stringify(bad)).toEqual([]);
    expect(r.exitCode).toBe(0);
    // (spec §13.4) both trees on the probe workspace: its bridge, and its target container's eth0 inside its namespace
    expect(r.findings.find((f) => f.id === 'probe:net-limits')).toMatchObject({ status: 'pass', detail: expect.stringMatching(/^downlink: installed and checked on hlg9\d{5} at 100 Mbit\/s; uplink: installed and checked on eth0 of hlg-ws-9\d{5} at 20 Mbit\/s/) });
    expect(r.findings.map((f) => f.id)).toEqual(
      expect.arrayContaining(['config', 'acl', 'cred:github-app-key', 'secrets', 'github-app', 'github-oauth', 'docker-version', 'runc', 'cgroups', 'apparmor', 'runtime', 'live-restore', 'uids', 'slice', 'firewall', 'maintenance', 'store', 'mounts', 'updatedb', 'memory', 'tls-public', 'tls-preview', 'aop', 'og-file', 'e2e-health', 'e2e-cache', 'e2e-preview', 'e2e-public', 'e2e-og', 'downloads', 'probe:CapEff is 0']),
    );
    // spec §13.12 / §13.14: the picture's facts (the fonts from og/shot.json, Cloudflare's cache on the second fetch)
    expect(r.facts.og).toEqual({ source: 'shot', bytes: PNG1.length, bytes2x: PNG2.length, fonts: [{ family: 'DejaVu Sans', glyphs: 72 }], cfCacheStatus: 'HIT' });
    expect(r.facts.docker).toMatchObject({ version: '27.3.1', runc: '1.2.8', cgroup: '2', defaultRuntime: 'runc', liveRestore: true });
    expect(r.facts.store).toEqual({ allocatedBytes: 300 * GIB, budgetBytes: 600 * GIB, hostFreeBytes: 500 * GIB });
    // the probe cleaned up after itself
    expect(fake.containers.size).toBe(0);
    expect(fake.networks.size).toBe(0);
  });

  it('(assistants, spec §13.19) skips their checks without assistants: in cloud.yaml, and asks for nothing', async () => {
    const r = await doctor(deps(), { configPath: '/etc/halugraph/cloud.yaml', probe: false });
    const found = r.findings.filter((f) => f.id.startsWith('assistants'));
    expect(found.map((f) => [f.id, f.status])).toEqual(['assistants-metadata', 'assistants-mcp', 'assistants-sign-in', 'assistants-network', 'assistants-dir'].map((id) => [id, 'skip']));
    expect(r.facts.assistants).toBeUndefined();
    // on, they are asked through the same fetch: this gateway answers none of their addresses
    const on = await doctor(deps({ loadConfig: async () => ({ ...config, assistants: { clients: ['claude'], extra: [] } }) }), { configPath: '/etc/halugraph/cloud.yaml', probe: false });
    expect(on.findings.find((f) => f.id === 'assistants-mcp')).toMatchObject({ status: 'fail', detail: expect.stringContaining('/_/mcp') });
    expect(on.facts.assistants).toEqual({ clients: ['claude'], extra: 0, connections: 0 });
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
    // openssl counts the days from the real date, so doctor's clock is the real one here
    const r = await doctor(deps({ now: Date.now, texts: { '/etc/halugraph/tls/origin-halugraph.example.pem': soon } }), { configPath: '/x', probe: false });
    expect(r.findings.find((f) => f.id === 'tls-public')?.status).toBe('warn');
    expect(r.exitCode).toBe(2);
    const wrong = await doctor(deps({ githubApp: () => ({ appInfo: async () => ({ id: 43, slug: 'halugraph' }) }) as never }), { configPath: '/x', probe: false });
    expect(wrong.findings.find((f) => f.id === 'github-app')?.status).toBe('fail');
    const creds = await doctor(deps({ responses: { 'https://github.example/login/oauth/access_token': () => Response.json({ error: 'incorrect_client_credentials' }) } }), { configPath: '/x', probe: false });
    expect(creds.findings.find((f) => f.id === 'github-oauth')?.status).toBe('fail');
  });

  describe('(spec §13.4) blocked host names and the network limits', () => {
    const T0 = NOW - 120_000;
    const ROWS: BlockedHostRow[] = [
      { name: 'fg.nilware.io', addresses: ['194.154.32.138'], status: 'ok', resolvedAt: new Date(T0).toISOString(), checkedAt: new Date(T0).toISOString() },
      { name: 'tkd.nilware.io', addresses: ['2.86.135.216'], status: 'ok', resolvedAt: new Date(NOW - 30_000).toISOString(), checkedAt: new Date(NOW - 30_000).toISOString() },
    ];
    /** cloud.yaml's `limits` without a network cap. */
    const LIMITS = { quotaGb: 50, cpus: 4, memoryGb: 6, pids: 2048, tmpGb: 2, maxProjects: 20, maxRunningProjects: 4, maxAttachmentMb: 50 };
    const SOURCE_ROUTE = '/proc/sys/net/ipv4/conf/all/accept_source_route';
    /** cloud.yaml with the blocked names, `caps` in `limits` (default: down 100, up 50) and `over`. */
    const withNet = (over: Partial<CloudConfig> = {}, caps: { netDownMbit?: number; netUpMbit?: number } = { netDownMbit: 100, netUpMbit: 50 }) =>
      ({ ...config, firewall: { extraBlocked: [], extraBlockedHosts: ['fg.nilware.io', 'tkd.nilware.io'] }, limits: { ...LIMITS, ...caps }, ...over }) as CloudConfig;
    type HostRunner = ReturnType<typeof recordingRunner> & { tc: ReturnType<typeof fakeTc> };
    /**
     * A host: systemctl and modprobe answered here (and `nsenter --version` when `nsenter` is given); `iptables -S
     * HLG-FWD` (the jump first unless `noJump` / `jumpLate`) and `-S HLG-HOSTS` (a drop for each of `listed` but
     * `notDropped`, `hostsBefore` above them, then RETURN); tc / ip / nsenter by a fake host (`.tc`) linked to the fake
     * Engine (its running containers' network namespaces); any other program exits 255.
     */
    const host = async (o: { missingModules?: string[]; notDropped?: string[]; noJump?: boolean; jumpLate?: boolean; listed?: string[]; hostsBefore?: string[]; nsenter?: CommandResult } = {}): Promise<HostRunner> => {
      const h = fakeTc({ bridges: /^hlg[0-9]+$/, sandboxes: dockerSandboxes(fake) });
      const listed = (o.listed ?? ['2.86.135.216', '194.154.32.138']).filter((x) => !(o.notDropped ?? []).includes(x));
      const text = (lines: string[]) => ({ code: 0, stdout: lines.join('\n') + '\n', stderr: '' });
      const runner = recordingRunner((f, a) => {
        if (f === 'systemctl') return { code: 0, stdout: 'LoadState=loaded\nMemoryMax=23622320128\nTasksMax=16384\n', stderr: '' };
        if (f === 'modprobe') return { code: (o.missingModules ?? []).includes(a[2]) ? 1 : 0, stdout: '', stderr: '' };
        const jump = '-A HLG-FWD -j HLG-HOSTS';
        if (f === 'iptables' && a.join(' ') === '-w 5 -S HLG-FWD') return text(['-N HLG-FWD', ...(o.noJump || o.jumpLate ? [] : [jump]), '-A HLG-FWD -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN', ...(o.jumpLate ? [jump] : []), '-A HLG-FWD -j RETURN']);
        if (f === 'iptables' && a.join(' ') === '-w 5 -S HLG-HOSTS') return text(['-N HLG-HOSTS', ...(o.hostsBefore ?? []), ...listed.map((x) => `-A HLG-HOSTS -d ${x}/32 -j DROP`), '-A HLG-HOSTS -j RETURN']);
        if (f === 'nsenter' && a.join(' ') === '--version' && o.nsenter) return o.nsenter;
        if (f === 'tc' || f === 'ip' || f === 'nsenter') return h.runner.run(f, a);
        return { code: 255, stdout: '', stderr: `test host: no ${f} here` };
      });
      return Object.assign(runner, { tc: h });
    };
    const docker = () => createDockerClient(fake.socketPath);
    /**
     * Workspace `seq` (7…15; user 994 + seq: workspace 7 is user 1001's) as wsd leaves it: its network `hlg-net-<seq>` labelled with `caps` (default
     * down 100, up 50), its container `hlg-ws-<seq>` running (unless `start: false`), and the trees wsd installs — the
     * bridge's, and the uplink inside the container's namespace unless `up: false` — through the host's linked fake tc
     * (its own runner: the host runner records doctor's commands only).
     */
    const workspace = async (r: HostRunner, o: { seq?: number; caps?: { netDownMbit?: number; netUpMbit?: number }; start?: boolean; up?: boolean } = {}) => {
      const seq = o.seq ?? 7;
      const user = 994 + seq;
      const subnet = `10.213.0.${seq * 16}/28`;
      const caps = o.caps ?? { netDownMbit: 100, netUpMbit: 50 };
      await docker().createNetwork(workspaceNetworkSpec({ seq, user, subnet, ...caps }));
      const t: ShapingTarget = { seq, bridge: `hlg${seq}`, hostAddress: `10.213.0.${seq * 16 + 1}`, ...(caps.netDownMbit !== undefined ? { downMbit: caps.netDownMbit } : {}), ...(caps.netUpMbit !== undefined ? { upMbit: caps.netUpMbit } : {}) };
      const shaper = createShaper({ runner: r.tc.runner, netnsIdentity: r.tc.identity });
      if (t.downMbit !== undefined || t.upMbit !== undefined) expect(await shaper.installDown(t)).toEqual([]);
      if (o.start === false) return { id: '', ino: 0n, key: '', startedAt: NaN };
      const id = await docker().createContainer(`hlg-ws-${seq}`, { Image: 'halugraph-workspace:0.7.0', Labels: { [LABEL_WORKSPACE]: String(user), [LABEL_SEQ]: String(seq) }, HostConfig: { NetworkMode: `hlg-net-${seq}` } } as never);
      await docker().startContainer(id);
      if (t.upMbit !== undefined && o.up !== false) {
        const u = uplinkNetnsOf((await docker().inspectContainer(id))!, { seq, user, subnet });
        if (!u.ok) throw new Error(u.problem);
        expect(await shaper.installUp(t, u.ns)).toEqual([]);
      }
      const c = fake.containers.get(id)!;
      return { id, ino: c.netnsIno!, key: fake.sandboxKeyOf(c), startedAt: Date.parse(c.startedAt) };
    };
    /** The files doctor read (`readText`) in the last run. */
    const reads: string[] = [];
    const report = async (d: Partial<DoctorDeps> & { texts?: Record<string, string | null> } = {}) => {
      reads.length = 0;
      const tc = (d.runner as Partial<HostRunner> | undefined)?.tc;
      const base = deps({ loadConfig: async () => withNet(), firewallCheck: async () => ({ ok: true, missing: [], blockedHosts: ROWS }), ...(tc ? { netnsIdentity: tc.identity } : {}), ...d });
      return doctor({ ...base, readText: async (f) => (reads.push(f), base.readText(f)) }, { configPath: '/x', probe: false });
    };
    const run = async (d: Parameters<typeof report>[0] = {}) => Object.fromEntries((await report(d)).findings.map((f) => [f.id, f]));
    /** doctor's own commands that enter a namespace (not `nsenter --version`). */
    const entered = (r: HostRunner) => r.calls.filter((c) => c.file === 'nsenter' && c.args[0] !== '--version');

    it("all in place: each name with its addresses and age; the modules; each running workspace's bridge, and its container's eth0 inside its namespace, against its caps", async () => {
      const runner = await host();
      const w = await workspace(runner);
      const r = await report({ runner });
      const by = Object.fromEntries(r.findings.map((f) => [f.id, f]));
      expect(by['blocked-hosts']).toMatchObject({ status: 'pass', detail: 'fg.nilware.io → 194.154.32.138 (resolved 2 min ago); tkd.nilware.io → 2.86.135.216 (resolved 30 s ago)' });
      expect(by['net-modules']).toMatchObject({ status: 'pass', detail: 'sch_htb, sch_fq_codel, cls_u32; nsenter from util-linux 2.39.3' });
      expect(by['net-limits']).toMatchObject({ status: 'pass', detail: 'hlg7: down 100 Mbit/s, up 50 Mbit/s' });
      expect(r.facts.netLimits).toEqual([{ seq: 7, downMbit: 100, upMbit: 50, uplink: 'checked' }]);
      // the uplink was read inside the container's namespace (Docker's SandboxKey of the container running now), after the proof
      expect(runner.lines()).toEqual(expect.arrayContaining([`nsenter --net=${w.key} ip -j addr show`, 'ip -j link show master hlg7', `nsenter --net=${w.key} tc qdisc show dev eth0`]));
      const lines = runner.lines();
      expect(lines.indexOf(`nsenter --net=${w.key} ip -j addr show`)).toBeLessThan(lines.indexOf(`nsenter --net=${w.key} tc qdisc show dev eth0`));
      // the host's own interface is never touched
      expect(runner.tc.qdiscShow('eth0')).toBe(FAKE_NIC_QDISC);
    });

    it('fails when an address is not dropped in HLG-FWD, when HLG-FWD does not jump to HLG-HOSTS first, when HLG-HOSTS is out of order, or when wsd does not block a configured name', async () => {
      const dropped = await run({ runner: await host({ notDropped: ['194.154.32.138'] }) });
      expect(dropped['blocked-hosts']).toMatchObject({ status: 'fail', detail: expect.stringMatching(/^194\.154\.32\.138 of fg\.nilware\.io is not dropped in HLG-FWD/), fix: expect.stringMatching(/halugraph-wsd/) });
      const noJump = await run({ runner: await host({ noJump: true }) });
      expect(noJump['blocked-hosts']).toMatchObject({ status: 'fail', detail: expect.stringMatching(/HLG-FWD does not jump to HLG-HOSTS first/) });
      // the jump is there (iptables -C would pass) but below the ESTABLISHED return: established connections pass
      const late = await run({ runner: await host({ jumpLate: true }) });
      expect(late['blocked-hosts']).toMatchObject({ status: 'fail', detail: expect.stringMatching(/HLG-FWD does not jump to HLG-HOSTS first/) });
      // every drop is there (iptables -C would pass) but a RETURN above them, or an ACCEPT: nothing is dropped
      const ret = await run({ runner: await host({ hostsBefore: ['-A HLG-HOSTS -j RETURN'] }) });
      expect(ret['blocked-hosts']).toMatchObject({ status: 'fail', detail: expect.stringMatching(/HLG-HOSTS: -j RETURN must be its last rule, once/) });
      const accept = await run({ runner: await host({ hostsBefore: ['-A HLG-HOSTS -j ACCEPT'] }) });
      expect(accept['blocked-hosts']).toMatchObject({ status: 'fail', detail: expect.stringMatching(/HLG-HOSTS: a rule that is not wsd's: -A HLG-HOSTS -j ACCEPT/) });
      const unknown = await run({ runner: await host(), firewallCheck: async () => ({ ok: true, missing: [], blockedHosts: [ROWS[1]] }) });
      expect(unknown['blocked-hosts']).toMatchObject({ status: 'fail', detail: expect.stringMatching(/^fg\.nilware\.io: wsd does not block it/) });
      // a wsd that reports no list at all (older than the key) fails every name
      const older = await run({ runner: await host(), firewallCheck: async () => ({ ok: true, missing: [] }) });
      expect(older['blocked-hosts'].status).toBe('fail');
      // wsd does not answer: the firewall check fails, this one is skipped
      const down = await run({ runner: await host(), firewallCheck: async () => Promise.reject(new Error('wsd is not reachable')) });
      expect(down['blocked-hosts'].status).toBe('skip');
    });

    it('warns on a failed lookup (held), a stale one (24 h), no record, none yet, a name that blocks nothing, more than 8 addresses, a resolver that failed', async () => {
      const failed = { ...ROWS[0], status: 'failed' as const, error: 'queryA ETIMEOUT fg.nilware.io', checkedAt: new Date(NOW).toISOString() };
      const cases: [BlockedHostRow, RegExp][] = [
        [failed, /fg\.nilware\.io: the lookup failed — the last addresses stay blocked/],
        [{ ...failed, stale: true, resolvedAt: new Date(NOW - 30 * 3600_000).toISOString() }, /no answer for 24 h or more — still blocked.*last answer 30 h ago/],
        [{ ...ROWS[0], status: 'none', addresses: [], resolvedAt: null, error: 'ENOTFOUND' }, /fg\.nilware\.io: no address record — it blocks nothing.*fg\.nilware\.io → nothing/],
        [{ ...ROWS[0], status: 'pending', addresses: [], resolvedAt: null, checkedAt: null }, /not looked up yet/],
        // a name that blocks nothing is never a pass: a name that blocks nothing is never a pass
        [{ ...failed, addresses: [], resolvedAt: null }, /fg\.nilware\.io: the lookup failed and nothing is blocked yet/],
        [{ ...ROWS[0], status: 'none', addresses: [], resolvedAt: null, error: 'no address that may be blocked (0.0.0.0)', ignored: ['0.0.0.0'] }, /fg\.nilware\.io: no address that may be blocked \(0\.0\.0\.0\) — it blocks nothing/],
        // more than 8 addresses; a resolver that failed while another answered
        [{ ...ROWS[0], capped: ['194.154.32.150'] }, /fg\.nilware\.io: more than 8 addresses — 194\.154\.32\.150 not blocked/],
        [{ ...ROWS[0], error: 'via 9.9.9.9: queryA ETIMEOUT fg.nilware.io' }, /fg\.nilware\.io: via 9\.9\.9\.9: queryA ETIMEOUT fg\.nilware\.io \(another resolver answered\)/],
      ];
      for (const [row, re] of cases) {
        const listed = [...row.addresses, ...ROWS[1].addresses];
        const by = await run({ runner: await host({ listed }), firewallCheck: async () => ({ ok: true, missing: [], blockedHosts: [row, ROWS[1]] }) });
        expect(by['blocked-hosts'], JSON.stringify(row)).toMatchObject({ status: 'warn', detail: expect.stringMatching(re), fix: expect.stringMatching(/resolvectl query/) });
      }
    });

    it("doctor's own lookup (the host's resolver and docker.dns, as wsd asks): an address HLG-HOSTS does not drop warns (wsd's next round adds it)", async () => {
      const asked: string[] = [];
      const lookupBlockedHost: DoctorDeps['lookupBlockedHost'] = async (_c, name) => (asked.push(name), name === 'fg.nilware.io' ? { kind: 'ok', addresses: ['194.154.32.138', '194.154.32.250', '1.1.1.1', '127.0.0.1'] } : { kind: 'failed', error: 'ETIMEOUT' });
      const by = await run({ runner: await host(), lookupBlockedHost });
      expect(asked).toEqual(['fg.nilware.io', 'tkd.nilware.io']);
      // docker.dns (1.1.1.1) and loopback are never blocked: not expected in HLG-HOSTS either
      expect(by['blocked-hosts']).toMatchObject({ status: 'warn', detail: expect.stringMatching(/^fg\.nilware\.io: doctor's own lookup gives 194\.154\.32\.250, which HLG-HOSTS does not drop/) });
      expect(by['blocked-hosts'].detail).not.toMatch(/1\.1\.1\.1|127\.0\.0\.1/);
      const same = await run({ runner: await host(), lookupBlockedHost: async (_c, name) => ({ kind: 'ok', addresses: name === 'fg.nilware.io' ? ['194.154.32.138'] : ['2.86.135.216'] }) });
      expect(same['blocked-hosts'].status).toBe('pass');
    });

    it("(spec §13.4) the real checkAcl names each entry's network cap overrides (net-modules counts them); an entry without one has no such key", async () => {
      const file = path.join(dir, 'acl caps ü.yaml');
      await fsp.writeFile(file, 'version: 1\nusers:\n  - github: alice\n    id: 5\n    net_up_mbit: 20\n  - github: bob\n    net_down_mbit: 30\n    net_up_mbit: 10\n  - github: carol\n', { mode: 0o600 });
      const real = { ...config, aclPath: file, insecureDev: true, limitsMax: { ...config.limitsMax, netDownMbit: 1000, netUpMbit: 500 } } as CloudConfig;
      expect(await realDoctorDeps().checkAcl(real)).toEqual({
        error: null,
        users: 3,
        entries: [
          { login: 'alice', kind: 'github', id: 5, netUpMbit: 20 },
          { login: 'bob', kind: 'github', netDownMbit: 30, netUpMbit: 10 },
          { login: 'carol', kind: 'github' },
        ],
      });
    });

    it('(regression: ornio, no IFB) cloud.yaml caps the downlink only: net-modules asks for sch_htb, sch_fq_codel and cls_u32 only — never ifb, act_mirred or sch_ingress, no nsenter, no source-routing read', async () => {
      const runner = await host({ missingModules: ['ifb', 'act_mirred', 'sch_ingress'] });
      const by = await run({ runner, loadConfig: async () => withNet({}, { netDownMbit: 100 }) });
      expect(by['net-modules']).toMatchObject({ status: 'pass', detail: 'sch_htb, sch_fq_codel, cls_u32' });
      expect(runner.calls.filter((c) => c.file === 'modprobe').map((c) => c.args)).toEqual(NET_MODULES.map((m) => ['-n', '-q', m]));
      expect(runner.calls.filter((c) => c.file === 'nsenter')).toEqual([]);
      expect(reads).not.toContain(SOURCE_ROUTE);
      expect(by['net-limits']).toMatchObject({ status: 'pass', detail: 'no workspace running' });
    });

    it('a missing module (cls_u32) fails naming the kernel option — never an IFB one', async () => {
      const mods = await run({ runner: await host({ missingModules: ['cls_u32'] }) });
      expect(mods['net-modules']).toMatchObject({ status: 'fail', detail: 'missing: cls_u32 (modprobe -n)', fix: expect.stringMatching(/linux-modules-extra.*CONFIG_NET_CLS_U32/) });
      expect(mods['net-modules'].fix).not.toMatch(/INGRESS|MIRRED|CONFIG_IFB/);
    });

    it("an uplink cap — from cloud.yaml, an ACL override alone, or a running workspace's labels — also needs nsenter, runc, accept_source_route 0 and a docker.dns off the host's loopback; every problem in one finding", async () => {
      // the downlink alone needs none of them: runsc, a loopback docker.dns and source routing do not matter
      const downOnly = withNet({ docker: { ...config.docker, runtime: 'runsc', dns: ['127.0.0.53'] } }, { netDownMbit: 100 });
      const quiet = await run({ runner: await host(), loadConfig: async () => downOnly, texts: { [SOURCE_ROUTE]: '1\n' } });
      expect(quiet['net-modules']).toMatchObject({ status: 'pass', detail: 'sch_htb, sch_fq_codel, cls_u32' });
      const sources: [string, Partial<DoctorDeps>, () => Promise<unknown>][] = [
        ['cloud.yaml', { loadConfig: async () => withNet({}, { netDownMbit: 100, netUpMbit: 20 }) }, async () => undefined],
        ['an ACL override', { loadConfig: async () => withNet({}, {}), checkAcl: async () => ({ error: null, users: 2, entries: [{ login: 'alice', kind: 'github', id: 5, netUpMbit: 20 }, { login: 'bob', kind: 'github' }] }) }, async () => undefined],
        // a workspace started while an uplink cap was configured (its network outlives the change of cloud.yaml)
        ["a running workspace's labels", { loadConfig: async () => withNet({}, {}) }, () => docker().createNetwork(workspaceNetworkSpec({ seq: 7, user: 1001, subnet: '10.213.0.112/28', netUpMbit: 20 }))],
      ];
      for (const [name, d, setup] of sources) {
        await setup();
        const cfg = await d.loadConfig!('/x');
        const runner = await host();
        const by = await run({ runner, ...d });
        expect(by['net-modules'], name).toMatchObject({ status: 'pass', detail: 'sch_htb, sch_fq_codel, cls_u32; nsenter from util-linux 2.39.3' });
        expect(runner.calls.filter((c) => c.file === 'nsenter').map((c) => c.args), name).toEqual([['--version']]);
        expect(reads, name).toContain(SOURCE_ROUTE);
        const noNsenter = await run({ runner: await host({ nsenter: { code: 127, stdout: '', stderr: 'spawn nsenter ENOENT' } }), ...d });
        expect(noNsenter['net-modules'], name).toMatchObject({ status: 'fail', detail: 'nsenter does not run (spawn nsenter ENOENT)', fix: expect.stringMatching(/apt-get install util-linux/) });
        const runsc = await run({ runner: await host(), ...d, loadConfig: async () => ({ ...cfg, docker: { ...cfg.docker, runtime: 'runsc' } }) });
        expect(runsc['net-modules'], name).toMatchObject({ status: 'fail', detail: 'an uplink cap with docker.runtime: runsc', fix: expect.stringMatching(/the uplink cap needs docker\.runtime: runc/) });
        const routed = await run({ runner: await host(), ...d, texts: { [SOURCE_ROUTE]: '1\n' } });
        expect(routed['net-modules'], name).toMatchObject({ status: 'fail', detail: 'net.ipv4.conf.all.accept_source_route is 1, not 0', fix: expect.stringMatching(/sysctl -w net\.ipv4\.conf\.all\.accept_source_route=0/) });
        const unreadable = await run({ runner: await host(), ...d, texts: { [SOURCE_ROUTE]: null } });
        expect(unreadable['net-modules'], name).toMatchObject({ status: 'fail', detail: 'net.ipv4.conf.all.accept_source_route is unreadable, not 0' });
        const dns = await run({ runner: await host(), ...d, loadConfig: async () => ({ ...cfg, docker: { ...cfg.docker, dns: ['127.0.0.53', '1.1.1.1'] } }) });
        expect(dns['net-modules'], name).toMatchObject({ status: 'fail', detail: "docker.dns 127.0.0.53 is on this host's loopback", fix: expect.stringMatching(/off the host's loopback/) });
      }
      // every problem in one finding, every distinct fix once
      const all = await run({ runner: await host({ missingModules: ['cls_u32'], nsenter: { code: 127, stdout: '', stderr: 'spawn nsenter ENOENT' } }), loadConfig: async () => withNet({}, { netUpMbit: 20 }), texts: { [SOURCE_ROUTE]: '2\n' } });
      expect(all['net-modules']).toMatchObject({ status: 'fail', detail: 'missing: cls_u32 (modprobe -n); nsenter does not run (spawn nsenter ENOENT); net.ipv4.conf.all.accept_source_route is 2, not 0' });
      expect(all['net-modules'].fix).toMatch(/CONFIG_NET_CLS_U32.*; apt-get install util-linux.*; sysctl -w net\.ipv4\.conf\.all\.accept_source_route=0/);
    });

    it('a workspace whose container Docker cannot inspect, has stopped or is gone: its bridge is checked, its uplink named as not checked — nothing enters a namespace', async () => {
      const runner = await host();
      const w = await workspace(runner);
      fake.failNext('GET', /^\/containers\/hlg-ws-7\/json$/, 500);
      const failed = await report({ runner });
      expect(Object.fromEntries(failed.findings.map((f) => [f.id, f]))['net-limits']).toMatchObject({ status: 'pass', detail: expect.stringMatching(/^hlg7: down 100 Mbit\/s, up 50 Mbit\/s \(uplink not checked: Docker: .*injected failure.*\)$/) });
      expect(failed.facts.netLimits).toEqual([{ seq: 7, downMbit: 100, upMbit: 50, uplink: 'not inspected' }]);
      await docker().stopContainer(w.id, 1);
      const stopped = await report({ runner });
      expect(Object.fromEntries(stopped.findings.map((f) => [f.id, f]))['net-limits']).toMatchObject({ status: 'pass', detail: 'hlg7: down 100 Mbit/s, up 50 Mbit/s (uplink not checked: hlg-ws-7 is not running)' });
      expect(stopped.facts.netLimits).toEqual([{ seq: 7, downMbit: 100, upMbit: 50, uplink: 'not running' }]);
      await docker().removeContainer(w.id);
      expect((await run({ runner }))['net-limits']).toMatchObject({ status: 'pass', detail: 'hlg7: down 100 Mbit/s, up 50 Mbit/s (uplink not checked: hlg-ws-7 is not running)' });
      expect(entered(runner)).toEqual([]);
      // the bridge is still checked while the container is not running
      runner.tc.dev('hlg7').classes.delete('1:20');
      expect((await run({ runner }))['net-limits']).toMatchObject({ status: 'fail', detail: 'hlg7 (downlink): class 1:20 (the limit) is missing' });
    });

    it('drift: a class gone from eth0 inside the namespace, a qdisc on the bridge that is not wsd\'s, a class gone from the bridge — each fails naming it, with how to look by hand', async () => {
      const runner = await host();
      const w = await workspace(runner);
      const old = () => w.startedAt + 60_000;
      runner.tc.dev('eth0', w.ino).classes.delete('1:20');
      const up = await run({ runner, now: old });
      expect(up['net-limits']).toMatchObject({ status: 'fail', detail: 'eth0 of hlg-ws-7 (uplink): class 1:20 (the limit) is missing' });
      expect(up['net-limits'].fix).toMatch(/tc -s qdisc show dev hlg<n>/);
      expect(up['net-limits'].fix).toMatch(/nsenter --net=/);
      expect(up['net-limits'].fix).toMatch(/run doctor as root/);
      runner.tc.seedIngress('hlg7');
      const both = await run({ runner, now: old });
      expect(both['net-limits']).toMatchObject({ status: 'fail', detail: "hlg7: an ingress qdisc ffff: is attached (not wsd's: only its htb tree may shape this device); eth0 of hlg-ws-7 (uplink): class 1:20 (the limit) is missing" });
      runner.tc.dev('hlg7').classes.delete('1:20');
      expect((await run({ runner, now: old }))['net-limits'].detail).toMatch(/^hlg7 \(downlink\): class 1:20 \(the limit\) is missing; hlg7: an ingress qdisc/);
      // doctor only reads: the host's own eth0 is untouched
      expect(runner.tc.qdiscShow('eth0')).toBe(FAKE_NIC_QDISC);
    });

    it("(OPS-13) an uplink not in place within 30 s of its container's start warns (wsd installs it before the start answers: run doctor again); from 30 s on it fails; a bridge problem fails at once", async () => {
      const runner = await host();
      const w = await workspace(runner, { up: false });
      const young = await run({ runner, now: () => w.startedAt + 5_000 });
      expect(young['net-limits']).toMatchObject({
        status: 'warn',
        detail: 'workspace 7 started 5 s ago and its uplink is not in place yet (eth0 of hlg-ws-7 (uplink): no htb root 1: (default 20)) — wsd installs it before the start answers; run doctor again in a minute',
        fix: expect.stringMatching(/run doctor again in a minute/),
      });
      expect((await run({ runner, now: () => w.startedAt + 30_000 }))['net-limits']).toMatchObject({ status: 'fail', detail: 'eth0 of hlg-ws-7 (uplink): no htb root 1: (default 20)' });
      runner.tc.dev('hlg7').classes.delete('1:20');
      const both = await run({ runner, now: () => w.startedAt + 5_000 });
      expect(both['net-limits']).toMatchObject({ status: 'fail', detail: expect.stringMatching(/^hlg7 \(downlink\): class 1:20 \(the limit\) is missing; workspace 7 started 5 s ago and its uplink is not in place yet/) });
    });

    it("the netns proof through doctor: a SandboxKey of another shape fails naming it; a key doctor cannot read (not root) fails with 'run doctor as root' — nothing enters the namespace", async () => {
      const runner = await host();
      const w = await workspace(runner);
      const old = () => w.startedAt + 60_000;
      fake.options.sandboxKey = () => 'default';
      const odd = await run({ runner, now: old });
      expect(odd['net-limits']).toMatchObject({ status: 'fail', detail: expect.stringMatching(/^hlg-ws-7 \(uplink\): Docker's SandboxKey "default" is not \/var\/run\/docker\/netns\/<12 hex>/) });
      delete fake.options.sandboxKey;
      runner.tc.setIdentity(w.key, { error: 'EACCES' });
      const denied = await run({ runner, now: old });
      expect(denied['net-limits']).toMatchObject({ status: 'fail', detail: `eth0 of hlg-ws-7 (uplink): ${w.key}: EACCES`, fix: expect.stringMatching(/run doctor as root/) });
      expect(entered(runner)).toEqual([]);
    });

    it('(G7) per direction, a workspace started before a cap cloud.yaml sets — or, with no ACL override of it, at another rate — warns: restart it', async () => {
      const capsNow = () => withNet({}, { netDownMbit: 100, netUpMbit: 20 });
      const entries = (more: { netUpMbit?: number } = {}) => async () => ({ error: null, users: 2, entries: [{ login: 'alice', kind: 'github' as const, id: 5 }, { login: 'bob', kind: 'github' as const, ...more }] });
      const runner = await host();
      // workspace 9 started at up 50; cloud.yaml says 20 now, and no ACL entry overrides the uplink
      await workspace(runner, { seq: 9 });
      const differs = await run({ runner, loadConfig: async () => capsNow(), checkAcl: entries() });
      expect(differs['net-limits']).toMatchObject({ status: 'warn', detail: 'workspace 9 runs at uplink 50 Mbit/s, cloud.yaml says 20 (started before the change); hlg9: down 100 Mbit/s, up 50 Mbit/s', fix: expect.stringMatching(/Restart workspace in the UI.*limits apply at the next start/) });
      // an ACL entry overrides the uplink (50 may be that user's), or doctor has no entries of the ACL: no such warning
      expect((await run({ runner, loadConfig: async () => capsNow(), checkAcl: entries({ netUpMbit: 50 }) }))['net-limits']).toMatchObject({ status: 'pass', detail: 'hlg9: down 100 Mbit/s, up 50 Mbit/s' });
      expect((await run({ runner, loadConfig: async () => capsNow() }))['net-limits']).toMatchObject({ status: 'pass' });
      // workspace 7 started before the uplink cap (down only), workspace 8 before both (no labels: uncapped)
      await workspace(runner, { seq: 7, caps: { netDownMbit: 100 } });
      await workspace(runner, { seq: 8, caps: {} });
      const missing = await run({ runner, loadConfig: async () => capsNow(), checkAcl: entries({ netUpMbit: 50 }) });
      expect(missing['net-limits'].status).toBe('warn');
      const notes = missing['net-limits'].detail!.split('; ');
      expect(notes).toEqual(expect.arrayContaining(['workspace 7 runs without its uplink limit (started before it was configured)', 'workspace 8 runs without its downlink and uplink limits (started before they were configured)', 'hlg7: down 100 Mbit/s, up no cap']));
      expect(missing['net-limits'].detail).not.toMatch(/runs at/);
      // a cap cloud.yaml does not set is never missing
      expect((await run({ runner, loadConfig: async () => withNet({}, { netDownMbit: 100 }), checkAcl: entries() }))['net-limits'].detail).toMatch(/^workspace 8 runs without its downlink limit \(started before it was configured\)/);
    });

    it('nothing configured anywhere (cloud.yaml, the ACL, the running workspaces; limits_max is no cap): the blocked hosts and the network limits are skipped — no tc, ip, nsenter, modprobe or iptables run, no /proc/sys read', async () => {
      const runner = await host();
      await workspace(runner, { seq: 8, caps: {} });
      const by = await run({
        runner,
        loadConfig: async () => ({ ...config, limits: LIMITS, limitsMax: { ...config.limitsMax, netDownMbit: 1000, netUpMbit: 500 } }) as CloudConfig,
        checkAcl: async () => ({ error: null, users: 1, entries: [{ login: 'alice', kind: 'github', id: 5 }] }),
      });
      expect(by['blocked-hosts'].status).toBe('skip');
      const NONE = 'no network limits configured (limits.net_down_mbit / net_up_mbit unset, no ACL override, no capped workspace running)';
      expect(by['net-modules']).toMatchObject({ status: 'skip', detail: NONE });
      expect(by['net-limits']).toMatchObject({ status: 'skip', detail: NONE });
      expect(runner.calls.filter((c) => ['modprobe', 'iptables', 'tc', 'ip', 'nsenter'].includes(c.file))).toEqual([]);
      expect(reads.filter((f) => f.startsWith('/proc/sys/'))).toEqual([]);
    });
  });

  it('ageText: seconds, minutes, hours, days', () => {
    expect([0, 89_000, 91_000, 89 * 60_000, 3 * 3600_000, 47 * 3600_000, 49 * 3600_000].map(ageText)).toEqual(['0 s', '89 s', '2 min', '89 min', '3 h', '47 h', '2 days']);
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

    describe('accounts made with a CD-Key (spec §13.3 Sign-up with a CD-Key)', () => {
      const signup = signupConfig({ publish: true, aiDailyUsd: 1 });
      const facts = (over: Partial<SignupFacts> = {}): SignupFacts => ({
        open: true,
        batches: [{ id: 'friends-1', note: 'friends', createdAt: '2026-12-01T10:00:00.000Z', unused: 10, used: 1, revoked: 2, expired: 0 }],
        accounts: [{ login: 'bob', state: 'active', profile: true }],
        deleted: ['gone'],
        capacity: { allocatedBytes: 100 * GIB, budgetBytes: 600 * GIB, unusedKeys: 10 },
        ...over,
      });
      const FILE = '/var/lib/halugraph/gateway/signup.json';
      const info = (over: Partial<FileInfo> = {}): FileInfo => ({ uid: 997, gid: 997, mode: 0o100600, isFile: true, isSymlink: false, ...over }) as FileInfo;
      const input = (over: Partial<SignupCheckInput> = {}): SignupCheckInput => ({
        config: { ...pwConfig, signup }, facts: { ok: true, facts: facts() }, file: info(), path: FILE, dataUid: 997, aclEntries: [], freeBytes: 500 * GIB, ...over,
      });

      it('all well: three passes', () => {
        const f = signupFindings(input());
        expect(Object.values(f).map((x) => x.status)).toEqual(['pass', 'pass', 'pass']);
        const conf = (over: object, s = signup) => signupFindings(input({ config: { ...pwConfig, publish: null, ai: null, ...over, signup: s } as never }))['signup-config'].detail;
        // what a new account may do is named: a forgotten publish: false is seen before the keys go out
        expect(conf({})).toBe('open, 5 GB for a new account');
        expect(conf({ publish: { access: 'everyone' }, ai: { access: 'everyone' } })).toBe('open, 5 GB for a new account, may publish, $1 of halugraph AI a day');
        expect(conf({ publish: { access: 'everyone' }, ai: { access: 'acl' } }, signupConfig({ publish: false }))).toBe('open, 5 GB for a new account, may not publish, no halugraph AI');
        expect(conf({ publish: { access: 'acl' } }, signupConfig({ open: false }))).toBe('closed, 5 GB for a new account, may not publish');
        expect(signupFindings(input({ file: null, facts: { ok: true, facts: facts({ batches: [], accounts: [], capacity: { allocatedBytes: 0, budgetBytes: 1, unusedKeys: 0 } }) } }))['signup-store'].status).toBe('pass');
      });

      it('signup-config warns: a small quota, no AI budget while everyone has AI, a reserved login that exists', () => {
        const small = signupFindings(input({ config: { ...pwConfig, signup: signupConfig({ limits: { quotaGb: 2 }, reservedLogins: ['bob'] }), ai: { access: 'everyone' } as never } }))['signup-config'];
        expect(small.status).toBe('warn');
        expect(small.detail).toMatch(/quota_gb 2.*ai_daily_usd.*account that exists: bob/);
        expect(signupFindings(input({ config: { ...pwConfig, signup, ai: { access: 'everyone' } as never } }))['signup-config'].status).toBe('pass');
      });

      it('signup-store fails: a link, a wrong owner, readable by others, damaged, a child that failed', () => {
        const of = (over: Partial<SignupCheckInput>) => signupFindings(input(over))['signup-store'];
        expect(of({ file: info({ isSymlink: true, isFile: false }) })).toMatchObject({ status: 'fail', detail: expect.stringContaining('symbolic link') });
        expect(of({ file: info({ isFile: false }) })).toMatchObject({ status: 'fail', detail: expect.stringContaining('not a regular file') });
        expect(of({ file: info({ uid: 0 }) })).toMatchObject({ status: 'fail', detail: expect.stringContaining('owned by uid 0'), fix: expect.stringContaining('chown') });
        expect(of({ file: info({ mode: 0o100644 }) })).toMatchObject({ status: 'fail', detail: expect.stringContaining('mode 0644') });
        const damaged = signupFindings(input({ facts: { ok: true, facts: facts({ problem: `${FILE}: damaged` }) } }));
        expect(damaged['signup-store']).toMatchObject({ status: 'fail', fix: expect.stringContaining('signup.json.prev') });
        expect(damaged['signup-capacity'].status).toBe('skip');
        expect(of({ facts: { ok: false, error: 'the child failed' } })).toMatchObject({ status: 'fail', detail: 'the child failed' });
      });

      it('signup-store warns: a login with a password in the ACL as well, and an admin without one', () => {
        const of = (e: Partial<AclEntrySummary>) => signupFindings(input({ config: { ...pwConfig, signup, limits: { ...config.limits, quotaGb: 50 } }, aclEntries: [{ login: 'bob', kind: 'password', role: 'user', ...e }] }))['signup-store'];
        expect(of({ hasPassword: true })).toMatchObject({ status: 'warn', detail: expect.stringContaining("bob's volume grows to 50 GB at the next start"), fix: expect.stringContaining('add quota_gb: 5') });
        expect(of({ hasPassword: true, quotaGb: 5 }).detail).not.toContain('grows');
        expect(of({ hasPassword: false, role: 'admin' })).toMatchObject({ status: 'warn', detail: expect.stringContaining('admin without a password') });
        expect(of({ hasPassword: false, quotaGb: 20 }).status).toBe('pass');
      });

      it('signup-capacity warns when the unused keys do not fit the budget or the disk', () => {
        const of = (over: Partial<SignupCheckInput>) => signupFindings(input(over))['signup-capacity'];
        expect(of({ facts: { ok: true, facts: facts({ capacity: { allocatedBytes: 560 * GIB, budgetBytes: 600 * GIB, unusedKeys: 9 } }) } })).toMatchObject({ status: 'warn', detail: expect.stringContaining('560 GB given out + 9 unused keys × 5 GB') });
        expect(of({ facts: { ok: true, facts: facts({ capacity: { allocatedBytes: 560 * GIB, budgetBytes: 600 * GIB, unusedKeys: 8 } }) } }).status).toBe('pass');
        expect(of({ freeBytes: 149 * GIB })).toMatchObject({ status: 'warn', detail: expect.stringContaining('host_min_free_gb') });
        expect(of({ freeBytes: 150 * GIB }).status).toBe('pass');
      });

      const run = async (o: { signup: boolean; ask?: () => Promise<SignupFactsResult>; missing?: string[]; file?: FileInfo | null }) => {
        const asked: string[] = [];
        const r = await doctor(
          deps({
            ...noGithub(),
            loadConfig: async () => ({ ...pwConfig, signup: o.signup ? signup : null }) as CloudConfig,
            checkAcl: async () => ({ error: null, users: 1, passwords: { missing: o.missing ?? [], invalid: [] }, entries: [] }),
            signupFacts: async (p) => (asked.push(p), o.ask ? o.ask() : { ok: true, facts: facts() }),
            ...(o.file === undefined ? {} : { files: { ...noGithub().files, [`${pwConfig.dataDir}/gateway`]: info({ isFile: false }), [`${pwConfig.dataDir}/gateway/signup.json`]: o.file } }),
          }),
          { configPath: '/x', probe: false },
        );
        return { r, asked, by: Object.fromEntries(r.findings.map((f) => [f.id, f])) };
      };

      it('doctor asks the child once with its own configuration, gives counts as facts, and sends nobody who signed up to acl passwd', async () => {
        const { r, asked, by } = await run({ signup: true, missing: ['bob'] });
        expect(asked).toEqual(['/x']);
        expect(r.facts.signup).toEqual({ open: true, batches: 1, keys: { unused: 10, used: 1, revoked: 2, expired: 0 }, accounts: 1, blocked: 0, deleted: 1 });
        expect(by['acl-passwords'].status).toBe('pass');
        expect(by['signup-config'].status).toBe('pass');
        expect((await run({ signup: true, ask: () => Promise.reject(new Error('boom')) })).by['signup-store']).toMatchObject({ status: 'fail', detail: expect.stringContaining('boom') });
      });

      it('without signup: skipped, nothing asked when there is no file; signup-off names accounts that cannot sign in', async () => {
        const off = await run({ signup: false, file: null });
        expect(off.asked).toEqual([]);
        for (const id of ['signup-config', 'signup-store', 'signup-capacity']) expect(off.by[id].status).toBe('skip');
        expect(off.by['signup-off']).toBeUndefined();
        const on = await run({ signup: false, file: info(), missing: ['bob'] });
        expect(on.by['signup-off']).toMatchObject({ status: 'warn', detail: expect.stringContaining('1 account, but cloud.yaml has no signup:') });
        expect(on.by['acl-passwords'].status).toBe('warn');
      });

      it('a link in place of the folder is reported by lstat, never walked through', async () => {
        const seen: string[] = [];
        const d = deps({ ...noGithub(), loadConfig: async () => ({ ...pwConfig, signup }) as CloudConfig, checkAcl: async () => ({ error: null, users: 0, passwords: { missing: [], invalid: [] }, entries: [] }), signupFacts: async () => ({ ok: true, facts: facts() }) });
        const real = d.fileInfo.bind(d);
        d.fileInfo = async (p) => (seen.push(p), p === `${pwConfig.dataDir}/gateway` ? info({ isSymlink: true, isFile: false }) : real(p));
        const r = await doctor(d, { configPath: '/x', probe: false });
        expect(r.findings.find((f) => f.id === 'signup-store')).toMatchObject({ status: 'fail', detail: expect.stringContaining('symbolic link') });
        expect(seen).not.toContain(`${pwConfig.dataDir}/gateway/signup.json`);
      });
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
      // (spec §13.13) each entry's login, kind and publish key for publish-config — never a hash
      expect(await realDoctorDeps().checkAcl(real)).toEqual({
        error: null,
        users: 3,
        passwords: { missing: ['bob', 'carol'], invalid: [] },
        entries: [
          { login: 'alice', kind: 'password', hasPassword: true, role: 'admin' },
          { login: 'bob', kind: 'password', hasPassword: false, role: 'user' },
          { login: 'carol', kind: 'password', hasPassword: false, role: 'user' },
        ],
      });
      await fsp.writeFile(file, `version: 1\nusers:\n  - login: alice\n    password: ${hash}\n    publish: true\n  - login: bob\n    publish: false\n`, { mode: 0o600 });
      const withPublish = await realDoctorDeps().checkAcl(real);
      expect(withPublish.entries).toEqual([
        { login: 'alice', kind: 'password', publish: true, hasPassword: true, role: 'user' },
        { login: 'bob', kind: 'password', publish: false, hasPassword: false, role: 'user' },
      ]);
      expect(JSON.stringify(withPublish)).not.toContain(hash.split('$')[4]);
      const broken = hash.replace('scrypt$16384$', 'scrypt$1000$');
      await fsp.writeFile(file, `version: 1\nusers:\n  - login: alice\n    password: ${broken}\n`, { mode: 0o600 });
      const r = await realDoctorDeps().checkAcl(real);
      expect(r.error).toMatch(/N must be a power of two/);
      expect(JSON.stringify(r)).not.toContain(broken.split('$')[4]);
      // a GitHub entry in a password file is the wrong kind: invalid
      await fsp.writeFile(file, 'version: 1\nusers:\n  - github: alice\n    id: 5\n', { mode: 0o600 });
      expect((await realDoctorDeps().checkAcl(real)).error).toMatch(/auth: password/);
      // and with auth: github the same file is read as GitHub entries (no password check)
      expect(await realDoctorDeps().checkAcl({ ...real, auth: 'github' } as CloudConfig)).toEqual({ error: null, users: 1, entries: [{ login: 'alice', kind: 'github', id: 5 }] });
      await fsp.writeFile(file, 'version: 1\nusers:\n  - github: alice\n    id: 5\n    publish: true\n  - github: bob\n', { mode: 0o600 });
      expect((await realDoctorDeps().checkAcl({ ...real, auth: 'github' } as CloudConfig)).entries).toEqual([
        { login: 'alice', kind: 'github', id: 5, publish: true },
        { login: 'bob', kind: 'github' },
      ]);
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
      expect(await realDoctorDeps().checkAcl({ ...real, auth: 'github' } as CloudConfig)).toEqual({ error: null, users: 1, entries: [{ login: 'alice', kind: 'github', id: 5 }] });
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

  describe('the brand pack (spec §13.18)', () => {
    const DIR = '/opt/sample-brand/current';
    /** What `current` points to. */
    const REAL = '/opt/sample-brand/1';
    const run = async (o: { dir?: string; edit?: (p: BrandPack) => BrandPack; over?: Parameters<typeof deps>[0] } = {}) => {
      const read = await readBrandPack(o.dir ?? SAMPLE_PACK);
      const readBrand = vi.fn(async () => (read.ok ? { ok: true as const, pack: (o.edit ?? ((p: BrandPack) => p))({ ...read.pack, dir: REAL }) } : read));
      const r = await doctor(deps({ loadConfig: async () => ({ ...config, brandDir: DIR }), readBrand, ...o.over }), { configPath: '/x', probe: false });
      return { r, readBrand, find: (id: string) => r.findings.find((f) => f.id === id) };
    };

    it('is not mentioned without brand: in cloud.yaml', async () => {
      const r = await doctor(deps(), { configPath: '/x', probe: false });
      expect(r.findings.some((f) => f.id === 'brand')).toBe(false);
    });

    it("a good pack passes, read by the rule for root's files; the release's own picture no longer counts", async () => {
      const t = await run();
      expect(t.readBrand).toHaveBeenCalledWith(DIR, { rootOnly: true });
      expect(t.find('brand')).toMatchObject({ status: 'pass', detail: 'Sample Studio' });
      expect(t.find('og-file')).toMatchObject({ status: 'skip', detail: expect.stringContaining('its pack has none') });
      expect(t.r.facts.brand).toMatchObject({ name: 'Sample Studio' });
    });

    it('one the gateway would not start with fails, and doctor goes on', async () => {
      const t = await run({ dir: '/nonexistent/pack' });
      expect(t.find('brand')).toMatchObject({ status: 'fail', detail: expect.stringMatching(/there is no such folder; the gateway does not start with it/) });
      expect(t.find('e2e-public')).toBeDefined();
    });

    describe('the AIs it offers (brand-agents)', () => {
      const offers = (agents: AgentOffer) => ({ aiName: 'Sample AI', agents });
      const on = { model: AI_ON.model, price: {}, broker: { state: { on: true } } } as Record<string, unknown>;
      const dead = { ...on, broker: null };
      const off = { ...on, broker: { state: { on: false, reason: 'no gemini-api-key credential' } } };
      it.each<[string, AgentOffer, AiConfig | null, Record<string, unknown> | undefined, string | null, RegExp | null]>([
        ['no list', null, AI_ON, on, null, null],
        ['the site\'s AI, on', ['site', 'codex'], AI_ON, on, 'pass', /^offers: Sample AI, Codex$/],
        ['no list entry for it, no ai:', ['claude'], null, undefined, 'pass', /^offers: Claude Code$/],
        ['only the site\'s, no ai:', ['site'], null, undefined, 'fail', /^this brand offers only Sample AI, and it is off: nobody can build \(no ai: in cloud\.yaml\)$/],
        ['only the site\'s, a budget of 0', ['site'], { ...AI_ON, dailyBudgetMicroUsd: 0 }, undefined, 'fail', /nobody can build \(ai\.daily_usd_per_user is 0\)/],
        ['only the site\'s, no answer', ['site'], AI_ON, dead, 'fail', /its broker does not answer/],
        ['only the site\'s, off', ['site'], AI_ON, off, 'fail', /no gemini-api-key credential/],
        ['only the site\'s, no price', ['site'], AI_ON, { ...on, price: null }, 'fail', /no price for gemini-3\.8-flash today/],
        ['beside others, off', ['claude', 'site'], AI_ON, off, 'warn', /^offers: Claude Code, Sample AI; Sample AI is off: no gemini-api-key/],
        ['not listed, but ai: is there', ['claude'], AI_ON, undefined, 'warn', /ai: is not used: the brand does not list site \(budgets in the ACL and signup\.ai_daily_usd do nothing\)/],
        ['not listed, and its broker is off', ['claude'], AI_ON, off, 'warn', /ai: is not used/],
        ['not listed, but its broker still runs', ['claude'], AI_ON, on, 'fail', /^offers: Claude Code; the AI broker still runs with an older list, which has site$/],
      ])('%s', (_name, agents, given, facts, status, detail) => {
        const f = brandAgentsFinding(offers(agents), given, facts);
        expect(f?.status ?? null).toBe(status);
        if (detail) expect(f!.detail).toMatch(detail);
      });

      it('in the report: only with a list; an unlisted paid AI skips the ai-* checks with the reason, but its broker is asked whether it is off', async () => {
        expect((await run()).find('brand-agents')).toBeUndefined();
        const edit = (p: BrandPack): BrandPack => ({ ...p, brand: { ...p.brand, agents: ['claude'] } });
        const hello = (state: object) => JSON.stringify({ ok: true, protocol: 1, state, model: AI_ON.model, day: '2026-10-11', version: '0.7.0' });
        const aiControl = vi.fn(async (_socket: string, _line: string) => '');
        const t = await run({ edit, over: { loadConfig: async () => ({ ...config, brandDir: DIR, ai: AI_ON }), aiControl } });
        expect(t.find('brand-agents')).toMatchObject({ status: 'warn' });
        expect(t.find('ai-config')).toMatchObject({ status: 'skip', detail: 'halugraph AI is off (the brand does not list site)' });
        expect(aiControl.mock.calls.map(([, l]) => JSON.parse(l))).toEqual([{ verb: 'hello' }]);
        expect(t.r.facts.brand).toMatchObject({ offers: ['claude'] });
        const over = (state: object) => ({ loadConfig: async () => ({ ...config, brandDir: DIR, ai: AI_ON }), aiControl: async () => hello(state) });
        expect((await run({ edit, over: over({ on: true }) })).find('brand-agents')).toMatchObject({ status: 'fail', fix: 'sudo systemctl restart halugraph-ai.service halugraph-gateway.service' });
        expect((await run({ edit, over: over({ on: false, reason: 'the brand does not list site' }) })).find('brand-agents')).toMatchObject({ status: 'warn' });
      });
    });

    it('what the gateway leaves out or makes up warns', async () => {
      const t = await run({ edit: (p) => ({ ...p, problems: [{ kind: 'missing', key: 'texts.signIn.h1', message: 'is not given; the neutral text is used' }] }) });
      expect(t.find('brand')).toMatchObject({ status: 'warn', detail: expect.stringContaining('texts.signIn.h1 is not given') });
    });

    it("a file only root can read fails: the gateway's user cannot", async () => {
      const file = `${REAL}/logo.svg`;
      const t = await run({ over: { files: { [file]: { uid: 0, mode: 0o100600, size: 1, isFile: true } } } });
      expect(t.find('brand')).toMatchObject({ status: 'fail', detail: `the gateway cannot read ${file}` });
    });

    const dirInfo = (mode: number): FileInfo => ({ uid: 0, mode: 0o40000 | mode, size: 1, isFile: false, isDir: true });
    it.each<[string, string, string, string]>([
      ['above the link', '/opt/sample-brand/current', '/srv/packs/1', '/opt/sample-brand'],
      ['above the folder it points to', '/opt/sample-brand/current', '/srv/packs/1', '/srv/packs'],
      ['further up', '/opt/a/b/c', '/opt/a/b/c', '/opt/a'],
    ])('a folder only root may enter fails: %s', async (_name, brandDir, real, closed) => {
      const over = { loadConfig: async () => ({ ...config, brandDir }), files: { [closed]: dirInfo(0o700) } };
      const f = (await run({ edit: (p) => ({ ...p, dir: real }), over })).find('brand');
      expect(f).toMatchObject({ status: 'fail', detail: `the gateway cannot read ${closed}`, fix: `chmod o+x ${closed}` });
    });

    it.each(['/home/ada/brand', '/root/brand', '/run/user/1000/brand', '/tmp/brand', '/var/tmp/brand'])('%s, which the services do not see, fails; also behind a link', async (hidden) => {
      const want = { status: 'fail', detail: expect.stringContaining(`do not see ${hidden}`), fix: expect.stringContaining('/opt') };
      expect((await run({ over: { loadConfig: async () => ({ ...config, brandDir: hidden }) } })).find('brand')).toMatchObject(want);
      expect((await run({ edit: (p) => ({ ...p, dir: hidden }) })).find('brand')).toMatchObject(want);
      expect((await run({ edit: (p) => ({ ...p, dir: '/srv/tmp/home/brand' }) })).find('brand')).toMatchObject({ status: 'pass' });
    });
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

  describe('(installers) the desktop downloads (spec §13.14 doctor: downloads)', () => {
    const run = (over: Parameters<typeof deps>[0] = {}) => doctor(deps(over), { configPath: '/x', probe: false });
    const find = (r: Awaited<ReturnType<typeof doctor>>, id: string) => r.findings.find((f) => f.id === id)!;
    const DIR = `${APP}/dist/downloads`;
    const FIX = 'npm run package, then npm run sign-release at a terminal, then release again (DEPLOY.md)';

    it('pass: <app>/dist/downloads read as the gateway reads it, checked to be this release; the detail names the release, seq, key and every file with its size', async () => {
      const calls: [string, string][] = [];
      const r = await run({ readDownloads: async (dir, release) => (calls.push([dir, release]), DOWNLOADS_OK) });
      expect(calls).toEqual([[DIR, '0.7.0']]);
      expect(find(r, 'downloads')).toEqual({
        id: 'downloads',
        status: 'pass',
        title: `the desktop downloads ${DIR}`,
        detail: `0.7.0-abc1234, seq 1791012345, key 0123456789abcdef: halugraph-0.7.0-abc1234-windows-setup.exe 3.4 MB, halugraph-0.7.0-abc1234-windows.tar.gz 3.4 MB, halugraph-0.7.0-abc1234-macos.tar.gz 2.1 MB, halugraph-0.7.0-abc1234-linux.tar.gz 2.1 MB, install.sh 14 KB`,
      });
      // after e2e-og, before e2e-preview's neighbours: the spec's table order
      const ids = r.findings.map((f) => f.id);
      expect(ids.indexOf('downloads')).toBeGreaterThan(ids.indexOf('e2e-og'));
    });

    it('warn: no dist/downloads/ — the landing page shows no downloads (a release made with --no-downloads)', async () => {
      const r = await run({ readDownloads: async () => ({ ok: false, missing: true, reason: `the folder ${DIR} does not exist` }) });
      expect(find(r, 'downloads')).toEqual({ id: 'downloads', status: 'warn', title: `the desktop downloads ${DIR}`, detail: `no ${DIR}: the landing page shows no downloads`, fix: FIX });
      expect(r.exitCode).toBe(2);
    });

    it('fail: present but refused — the reason; an unknown key names its key id', async () => {
      const r = await run({ readDownloads: async () => ({ ok: false, reason: 'signed with an unknown key fedcba9876543210' }) });
      expect(find(r, 'downloads')).toEqual({
        id: 'downloads',
        status: 'fail',
        title: `the desktop downloads ${DIR}`,
        detail: 'the gateway refuses them: signed with an unknown key fedcba9876543210',
        fix: `${FIX}; the release key must be in src/shared/releaseKeys.ts (spec §14.9)`,
      });
      expect(r.exitCode).toBe(1);
      const damaged = await run({ readDownloads: async () => ({ ok: false, reason: 'install.sh does not match its SHA-256 in the manifest' }) });
      expect(find(damaged, 'downloads')).toMatchObject({ status: 'fail', detail: 'the gateway refuses them: install.sh does not match its SHA-256 in the manifest', fix: FIX });
    });

    it('the real reader on a real folder (test keys): pass for this release, fail for another release', async () => {
      const app = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg doctor dl ü-'));
      try {
        const t = await writeTestDownloads(path.join(app, 'dist', 'downloads'), { release: '0.7.0-abc1234', sizes: REALISTIC_PACKAGE_SIZES, key: testReleaseKey('doctor') });
        const reader = (dir: string, release: string) => readDownloads(dir, { keys: [t.key.key], release });
        const config0 = await deps().loadConfig('/x');
        const ok = await run({ appRoot: app, readDownloads: reader, loadConfig: async () => ({ ...config0, version: '0.7.0-abc1234' }) });
        expect(find(ok, 'downloads')).toMatchObject({ status: 'pass', detail: expect.stringContaining(`key ${t.key.key.id}: halugraph-0.7.0-abc1234-windows-setup.exe 3.4 MB`) });
        const other = await run({ appRoot: app, readDownloads: reader, loadConfig: async () => ({ ...config0, version: '0.7.1-def5678' }) });
        expect(find(other, 'downloads')).toMatchObject({ status: 'fail', detail: 'the gateway refuses them: the manifest is for 0.7.0-abc1234, not for this release 0.7.1-def5678' });
      } finally {
        await fsp.rm(app, { recursive: true, force: true });
      }
    });

    it('realDoctorDeps reads with the real reader', () => {
      expect(typeof realDoctorDeps().readDownloads).toBe('function');
    });
  });

  describe('published sites (spec §13.13 Doctor)', () => {
    const MIB = 1024 * 1024;
    const PUB = { domain: 'halugraph.cc', access: 'acl' as const, maxSites: 10, maxSiteBytes: 100 * MIB, maxSiteFiles: 5000 };
    const pubConfig = { ...config, dataDir: '/var/lib/halugraph', publish: PUB } as CloudConfig;
    const SITES = '/var/lib/halugraph/sites';
    const [V1, V2, VQ] = ['a', 'b', 'c'].map((c) => c.repeat(24));
    const site = (version: string, slug: string, bytes: number) => ({ version, compile: '20261001-120000', slug, publishedAt: '2026-10-01T12:00:00.000Z', bytes, files: 12, skipped: 0, sha256: 'f'.repeat(64) });
    const INDEX = JSON.stringify({
      schema: 1,
      users: {
        '1001': { login: 'alice', default: 'aaaaaaaaaaaa', epoch: 5, sites: { aaaaaaaaaaaa: site(V1, 'neon-synth', 3_000_000), bbbbbbbbbbbb: site(V2, 'drums', 1_000_000) } },
        '1002': { login: 'bob', epoch: 1, sites: {} },
      },
      retired: [{ version: 'd'.repeat(24), since: '2026-10-01T12:00:00.000Z', bytes: 1000 }],
      quarantined: [{ version: VQ, userId: 1002, projectId: 'cccccccccccc', slug: 'spam', by: 'alice', at: '2026-10-01T12:00:00.000Z', reason: 'phishing', until: '2026-10-31T12:00:00.000Z', compile: '20261001-110000', publishedAt: '2026-10-01T11:00:00.000Z', bytes: 500, files: 3 }],
    });
    const BLOCKS = JSON.stringify({ schema: 1, users: { '1002': { by: 'alice', at: '2026-10-01T12:00:00.000Z', reason: 'phishing' } } });
    const PROBE = 'https://doctor.halugraph.cc/hlg-cache-probe.js';
    let pubPem = '';
    let otherPem = '';
    const fingerprint = (pem: string) => new X509Certificate(pem).fingerprint256;
    beforeAll(async () => {
      pubPem = await cert(['halugraph.cc', '*.halugraph.cc'], 365);
      otherPem = await cert(['ornio.nilware.io'], 365); // the default-ssl catch-all's certificate
    });
    /** The probe's answers, one per fetch (the second from Cloudflare's edge, not cached). */
    const probeAnswers = (o: { first?: Record<string, string>; second?: Record<string, string>; status?: number } = {}) => {
      let n = 0;
      return () => {
        const extra = n++ === 0 ? o.first : o.second;
        return new Response('// halugraph doctor probe\n', {
          status: o.status ?? 200,
          headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', etag: '"hlg-cache-probe-1"', 'x-content-type-options': 'nosniff', 'cf-ray': '8abc-AMS', 'cf-cache-status': 'DYNAMIC', ...extra },
        });
      };
    };
    type GatewayFile = Awaited<ReturnType<NonNullable<DoctorDeps['readGatewayFile']>>>;
    function pubDeps(o: Parameters<typeof deps>[0] & { gatewayFiles?: Record<string, GatewayFile>; vEntries?: string[] | null } = {}): DoctorDeps {
      const { gatewayFiles, vEntries, ...over } = o;
      const files: Record<string, GatewayFile> = { [`${SITES}/index.json`]: { ok: true, text: INDEX }, [`${SITES}/blocks.json`]: { ok: true, text: BLOCKS }, ...gatewayFiles };
      return deps({
        loadConfig: async () => pubConfig,
        checkAcl: async () => ({ error: null, users: 2, entries: [{ login: 'alice', kind: 'github', id: 1001, publish: true }, { login: 'bob', kind: 'github', id: 1002 }] }),
        statfs: async () => ({ bavail: (500 * GIB) / 4096, bsize: 4096, ffree: 1_000_000 }),
        readGatewayFile: async (f) => files[f] ?? { ok: false, problem: 'missing' },
        listDir: async (dir) => (dir === `${SITES}/v` ? (vEntries === undefined ? [V1, V2, VQ] : vEntries) : null),
        treeBytes: async (dir) => (dir === `${SITES}/v/${VQ}/f` ? 777 : null),
        tlsPeer: async () => ({ answer: 'refused', fingerprint256: fingerprint(pubPem) }),
        ...over,
        files: {
          '/var/lib/halugraph': { uid: 999, mode: 0o40700, size: 4096, isFile: false, isDir: true },
          [SITES]: { uid: 999, mode: 0o40700, size: 4096, isFile: false, isDir: true },
          ...over.files,
        },
        texts: { '/etc/halugraph/tls/origin-halugraph.cc.pem': pubPem, ...over.texts },
        responses: {
          'https://halugraph.cc/': () => new Response(null, { status: 302, headers: { location: 'https://halugraph.example/', 'cache-control': 'no-store', 'cf-ray': '8abc-AMS' } }),
          // (featured, spec §13.16) www. always redirects
          'https://www.halugraph.cc/': () => new Response(null, { status: 302, headers: { location: 'https://halugraph.example/', 'cache-control': 'no-store', 'cf-ray': '8abc-AMS' } }),
          [PROBE]: probeAnswers(),
          ...over.responses,
        },
      });
    }
    const run = (o: Parameters<typeof pubDeps>[0] = {}) => doctor(pubDeps(o), { configPath: '/etc/halugraph/cloud.yaml', probe: false });
    const find = (r: Awaited<ReturnType<typeof doctor>>, id: string) => r.findings.find((f) => f.id === id)!;
    const IDS = ['publish-config', 'tls-publish', 'aop-publish', 'e2e-publish-apex', 'e2e-publish-site', 'sites-dir'];

    it('a healthy publishing setup passes every new check (exit 0), with facts.publish', async () => {
      const r = await run();
      const bad = r.findings.filter((f) => f.status === 'fail' || f.status === 'warn');
      expect(bad, JSON.stringify(bad)).toEqual([]);
      expect(r.exitCode).toBe(0);
      for (const id of IDS) expect(find(r, id)?.status, id).toBe('pass');
      expect(find(r, 'publish-config').detail).toBe('publishing on halugraph.cc: access acl, 1 user may publish, 2 sites, 3.8 MB');
      expect(find(r, 'aop-publish').detail).toMatch(/the publish vhost's certificate/);
      expect(r.facts.publish).toEqual({ domain: 'halugraph.cc', access: 'acl', users: 1, sites: 2, bytes: 4_000_000, quarantinedBytes: 777, dataDirFreeBytes: 500 * GIB, dataDirFreeInodes: 1_000_000, featured: 0 });
      expect(find(r, 'e2e-publish-apex').detail).toBe('302 to https://halugraph.example/ through Cloudflare (nothing featured); www.halugraph.cc 302 too');
      // its certificate is checked like the others, by name and expiry
      expect(find(r, 'tls-publish').detail).toMatch(/^valid until /);
    });

    it('publish_domain unset: every publishing check is skipped with "publish_domain unset", and nothing on the publish domain is fetched', async () => {
      const fetched: string[] = [];
      const base = deps();
      const r = await doctor(
        deps({
          fetch: (async (url: string | URL, init?: RequestInit) => {
            fetched.push(String(url));
            return base.fetch(url, init);
          }) as typeof fetch,
          tlsPeer: async () => {
            throw new Error('no publish vhost to probe');
          },
        }),
        { configPath: '/x', probe: false },
      );
      for (const id of IDS) expect(find(r, id), id).toMatchObject({ status: 'skip', detail: 'publish_domain unset' });
      expect(fetched.filter((u) => u.includes('halugraph.cc'))).toEqual([]);
      expect(r.facts.publish).toBeUndefined();
      expect(r.exitCode).toBe(0);
    });

    it('publish-config warns with access: everyone (the Public Suffix List) and for GitHub entries without id (a rename picks the host)', async () => {
      const everyone = await run({ loadConfig: async () => ({ ...pubConfig, publish: { ...PUB, access: 'everyone' } }) as CloudConfig });
      const e = find(everyone, 'publish-config');
      expect(e.status).toBe('warn');
      expect(e.detail).toContain('publishing on halugraph.cc: access everyone, 2 users may publish, 2 sites, 3.8 MB');
      expect(e.detail).toContain('until halugraph.cc is on the Public Suffix List in stable browsers, every user\'s site is one site — §13.13');
      expect(e.fix).toMatch(/keep publishing\.access: acl until the PSL entry ships/);
      expect(e.fix).toMatch(/expected on ornio/);
      expect(everyone.exitCode).toBe(2);
      const noId = await run({ checkAcl: async () => ({ error: null, users: 3, entries: [{ login: 'alice', kind: 'github', id: 1001, publish: true }, { login: 'bob', kind: 'github', publish: true }, { login: 'carol', kind: 'github' }] }) });
      const n = find(noId, 'publish-config');
      expect(n.status).toBe('warn');
      expect(n.detail).toContain('2 users may publish');
      expect(n.detail).toContain('GitHub ACL entries without id: bob, carol — a GitHub rename picks the host (the next holder of a login gets <login>.halugraph.cc)');
      expect(n.fix).toMatch(/add each one's numeric GitHub id \(id:\) to the ACL/);
      // both at once: one finding naming both
      const both = await run({ loadConfig: async () => ({ ...pubConfig, publish: { ...PUB, access: 'everyone' } }) as CloudConfig, checkAcl: async () => ({ error: null, users: 1, entries: [{ login: 'bob', kind: 'github' }] }) });
      expect(both.findings.filter((f) => f.id === 'publish-config')).toHaveLength(1);
      expect(find(both, 'publish-config').detail).toMatch(/Public Suffix List.*GitHub ACL entries without id: bob/);
      // password entries have no GitHub id to pin: no such warning; a login that cannot be a host does not count
      const pw = await run({
        loadConfig: async () => ({ ...pubConfig, auth: 'password' }) as CloudConfig,
        checkAcl: async () => ({ error: null, users: 3, passwords: { missing: [], invalid: [] }, entries: [{ login: 'alice', kind: 'password', publish: true }, { login: 'bob-', kind: 'password', publish: true }, { login: 'admin', kind: 'password', publish: true }] }),
      });
      expect(find(pw, 'publish-config')).toMatchObject({ status: 'pass', detail: 'publishing on halugraph.cc: access acl, 1 user may publish, 2 sites, 3.8 MB' });
      // an ACL that does not load: the count is unknown, the ACL check fails on its own
      const broken = await run({ checkAcl: async () => ({ error: 'acl.yaml: 4:5: unknown key "x"' }) });
      expect(find(broken, 'publish-config').detail).toBe('publishing on halugraph.cc: access acl, ? users may publish, 2 sites, 3.8 MB');
    });

    it('tls-publish: the Origin CA certificate must name the domain and its wildcard, and not expire', async () => {
      const r = async (pem: string | null) => find(await run({ now: Date.now, texts: { '/etc/halugraph/tls/origin-halugraph.cc.pem': pem } }), 'tls-publish');
      expect(await r(null)).toMatchObject({ status: 'fail', detail: '/etc/halugraph/tls/origin-halugraph.cc.pem is missing', fix: expect.stringMatching(/Origin CA/) });
      expect(await r(await cert(['halugraph.cc'], 365))).toMatchObject({ status: 'fail', detail: 'does not name *.halugraph.cc' });
      expect(await r(await cert(['halugraph.cc', '*.halugraph.cc'], 10))).toMatchObject({ status: 'warn', detail: expect.stringMatching(/^expires /) });
    });

    it('aop-publish: the handshake fails (AOP) or Apache answers 403 (ranges) — with origin-<d>.pem, never another vhost\'s certificate', async () => {
      const aop = async (answer: 'answered' | 'forbidden' | 'refused' | 'unreachable', fp: string | null, texts: Record<string, string | null> = {}) =>
        find(await run({ tlsPeer: async () => ({ answer, fingerprint256: fp }), texts }), 'aop-publish');
      expect(await aop('refused', fingerprint(pubPem))).toMatchObject({ status: 'pass' });
      expect(await aop('forbidden', fingerprint(pubPem))).toMatchObject({ status: 'pass', detail: expect.stringMatching(/Cloudflare's address ranges.*halugraph-publish-cf-ranges\.conf/) });
      const answered = await aop('answered', fingerprint(pubPem));
      expect(answered).toMatchObject({ status: 'fail', detail: expect.stringMatching(/without the origin-pull client certificate/), fix: expect.stringMatching(/halugraph-publish/) });
      // the default-ssl catch-all (or the main vhost) presents its own certificate: the publish vhost is not enabled —
      // also when that vhost answers (no origin check there): the cause is the vhost, not a missing SSLVerifyClient
      for (const answer of ['refused', 'forbidden', 'answered'] as const) {
        const other = await aop(answer, fingerprint(otherPem));
        expect(other, answer).toMatchObject({ status: 'fail', detail: expect.stringMatching(/not origin-halugraph\.cc\.pem/), fix: expect.stringMatching(/a2ensite halugraph-publish/) });
      }
      expect(await aop('refused', null)).toMatchObject({ status: 'warn', detail: expect.stringMatching(/before a certificate/) });
      expect(await aop('unreachable', null)).toMatchObject({ status: 'warn', detail: expect.stringMatching(/nothing listens on 127\.0\.0\.1:443/) });
      expect(await aop('refused', fingerprint(pubPem), { '/etc/halugraph/tls/origin-halugraph.cc.pem': null })).toMatchObject({ status: 'fail', detail: expect.stringMatching(/origin-halugraph\.cc\.pem is missing/) });
    });

    it('e2e-publish-apex: 302 to <public_url>/ through Cloudflare; www. too; another Location, no cf-ray, another status fail', async () => {
      const apex = async (res: () => Response, www?: () => Response) => find(await run({ responses: { 'https://halugraph.cc/': res, ...(www ? { 'https://www.halugraph.cc/': www } : {}) } }), 'e2e-publish-apex');
      expect(await apex(() => new Response('hi', { status: 404, headers: { 'cf-ray': 'x' } }))).toMatchObject({ status: 'fail', detail: expect.stringMatching(/HTTP 404, not 302, 200 or 503/), fix: expect.stringMatching(/apex and www records.*publish vhost/) });
      expect(await apex(() => new Response(null, { status: 302, headers: { location: 'https://evil.example/', 'cf-ray': 'x' } }))).toMatchObject({ status: 'fail', detail: expect.stringMatching(/Location https:\/\/evil\.example\/, not https:\/\/halugraph\.example\//) });
      expect(await apex(() => new Response(null, { status: 302, headers: { location: 'https://halugraph.example/' } }))).toMatchObject({ status: 'fail', detail: expect.stringMatching(/no cf-ray/) });
      // (featured, spec §13.16) www. always redirects, also while the apex shows the Featured page
      const redirect = () => new Response(null, { status: 302, headers: { location: 'https://halugraph.example/', 'cf-ray': 'x' } });
      expect(await apex(redirect, () => new Response('a page', { status: 200, headers: { 'cf-ray': 'x' } }))).toMatchObject({ status: 'fail', detail: expect.stringMatching(/www\.halugraph\.cc answered HTTP 200, not 302/) });
      expect(await apex(redirect, () => new Response(null, { status: 302, headers: { location: 'https://halugraph.cc/', 'cf-ray': 'x' } }))).toMatchObject({ status: 'fail', detail: expect.stringMatching(/www\.halugraph\.cc: Location https:\/\/halugraph\.cc\/, not https:\/\/halugraph\.example\//) });
      expect(await apex(redirect, () => new Response(null, { status: 302, headers: { location: 'https://halugraph.example/' } }))).toMatchObject({ status: 'fail', detail: expect.stringMatching(/www\.halugraph\.cc: no cf-ray/) });
    });

    describe('(featured, spec §13.16) the apex with pins', () => {
      const SITES_FEATURED = `${SITES}/featured.json`;
      const PIN = (userId: number, projectId: string, n: number): FeaturedPin => ({ userId, projectId, version: String(n).repeat(24).slice(0, 24), compile: '20261001-120000', pinnedAt: '2026-10-01T12:00:00.000Z', pinnedBy: 'alice' });
      const PINS = checkedFeaturedText([PIN(1001, 'aaaaaaaaaaaa', 1), PIN(1001, 'bbbbbbbbbbbb', 2)]);
      const withPins = { [SITES_FEATURED]: { ok: true, text: PINS } } as const;
      const SCRIPT = 'document.documentElement.classList.add("js");\n';
      const LD = '{"@context":"https://schema.org","@graph":[{"@type":"CollectionPage","name":"Featured works — halugraph.cc"}]}';
      const PICTURE = `/_/featured/${'c'.repeat(32)}.png`;
      const hash = (t: string) => `'sha256-${createHash('sha256').update(t, 'utf8').digest('base64')}'`;
      /** The Featured page as the gateway writes it: one executable inline script, the JSON-LD block, a picture. */
      const pageHtml = (o: { scripts?: string[]; ld?: string; body?: string; picture?: string | null } = {}) =>
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Featured works — halugraph.cc</title>${o.picture === null ? '' : `<meta property="og:image" content="https://halugraph.cc${o.picture ?? PICTURE}">`}<script type="application/ld+json">${o.ld ?? LD}</script><style>body{margin:0}</style></head><body><h1>Featured works</h1>` +
        `<article aria-labelledby="w1"><a href="https://alice.halugraph.cc/neon-synth/">${o.picture === null ? '' : `<img src="https://halugraph.cc${o.picture ?? PICTURE}" width="1200" height="630" alt="">`}</a><h2 id="w1">Neon synth</h2></article>${o.body ?? ''}` +
        (o.scripts ?? [SCRIPT]).map((s) => `<script>${s}</script>`).join('') +
        '</body></html>';
      const CSP = (scriptSrc: string, frameSrc: string | null = 'https://alice.halugraph.cc') =>
        `default-src 'none'; script-src ${scriptSrc}; style-src 'unsafe-inline'; img-src 'self' data:;${frameSrc === null ? '' : ` frame-src ${frameSrc};`} base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'; require-trusted-types-for 'script'; trusted-types 'none'`;
      /** The gateway's ETag: the first 32 hex of the body's SHA-256. */
      const etagOf = (body: string) => `"${createHash('sha256').update(body, 'utf8').digest('hex').slice(0, 32)}"`;
      const pageHeaders = (scriptSrc = hash(SCRIPT)): Record<string, string> => ({
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-cache',
        'clear-site-data': '"cookies"',
        'content-security-policy': CSP(scriptSrc),
        'x-frame-options': 'DENY',
        'x-content-type-options': 'nosniff',
        'cf-ray': '8abc-AMS',
        'cf-cache-status': 'DYNAMIC',
      });
      const page = (o: { html?: string; headers?: Record<string, string | null> } = {}) => () => {
        const html = o.html ?? pageHtml();
        const headers = Object.fromEntries(Object.entries({ ...pageHeaders(), etag: etagOf(html), ...o.headers }).filter((e): e is [string, string] => e[1] !== null));
        return new Response(html, { status: 200, headers });
      };
      /** The picture's two fetches (spec: never a Cloudflare HIT). */
      const picture = (o: { second?: Record<string, string>; status?: number; type?: string } = {}) => {
        let n = 0;
        return () => new Response(new Uint8Array(PNG1), { status: o.status ?? 200, headers: { 'content-type': o.type ?? 'image/png', 'cache-control': 'public, max-age=31536000, immutable', 'cdn-cache-control': 'no-store', 'cf-ray': '8abc-AMS', 'cf-cache-status': 'DYNAMIC', ...(n++ > 0 ? o.second : {}) } });
      };
      const apex = async (o: { res?: () => Response; pic?: () => Response; files?: Record<string, GatewayFile>; config?: CloudConfig; fetched?: string[] } = {}) => {
        const r = await run({
          gatewayFiles: o.files ?? withPins,
          ...(o.config ? { loadConfig: async () => o.config! } : {}),
          responses: { 'https://halugraph.cc/': o.res ?? page(), [`https://halugraph.cc${PICTURE}`]: o.pic ?? picture() },
        });
        return find(r, 'e2e-publish-apex');
      };

      it('a 302 while featured.json holds pins warns (none shown — the admin page says why); not with max_featured: 0, nor with no pins', async () => {
        const redirect = () => new Response(null, { status: 302, headers: { location: 'https://halugraph.example/', 'cache-control': 'no-store', 'cf-ray': '8abc-AMS' } });
        expect(await apex({ res: redirect })).toMatchObject({ status: 'warn', detail: expect.stringContaining("2 pins, none shown — the admin page's Featured works card says why"), fix: expect.stringMatching(/Featured works card/) });
        const off = { ...pubConfig, publish: { ...PUB, maxFeatured: 0 } } as CloudConfig;
        expect(await apex({ res: redirect, config: off })).toMatchObject({ status: 'pass', detail: expect.stringMatching(/max_featured: 0/) });
        expect(await apex({ res: redirect, files: {} })).toMatchObject({ status: 'pass' });
        // one pin: the singular
        const one = { [SITES_FEATURED]: { ok: true, text: checkedFeaturedText([PIN(1001, 'aaaaaaaaaaaa', 1)]) } } as Record<string, GatewayFile>;
        expect((await apex({ res: redirect, files: one })).detail).toContain('1 pin, none shown');
      });

      it('the Featured page (200) passes: its headers, the executable script\'s hash only, frame-src, the picture fetched twice', async () => {
        const fetched: string[] = [];
        const base = pubDeps({ gatewayFiles: withPins, responses: { 'https://halugraph.cc/': page(), [`https://halugraph.cc${PICTURE}`]: picture() } });
        const r = await doctor({ ...base, fetch: ((url: string | URL, init?: RequestInit) => (fetched.push(String(url)), base.fetch(url, init))) as typeof fetch }, { configPath: '/etc/halugraph/cloud.yaml', probe: false });
        const f = find(r, 'e2e-publish-apex');
        expect(f, JSON.stringify(f)).toMatchObject({ status: 'pass', detail: 'the Featured page through Cloudflare (2 pins): no-cache, its script hash, no cookie; the picture twice, never cached; www.halugraph.cc 302' });
        expect(fetched.filter((u) => u === `https://halugraph.cc${PICTURE}`)).toHaveLength(2);
        expect(r.facts.publish).toMatchObject({ featured: 2 });
        // a relative picture address is fetched on the apex; a page without a picture fetches none
        expect((await apex({ res: page({ html: pageHtml({ picture: null }) }) })).status).toBe('pass');
      });

      it('the Featured page fails on each of: a script hash that does not match, the JSON-LD block\'s hash, an injected script, /cdn-cgi/, a cookie, X-Robots-Tag, no Clear-Site-Data, no frame-src, cache-control, no ETag, X-Frame-Options, a cached page, no pins in featured.json, a picture that is cached, not a picture or missing', async () => {
        const rewritten = 'document.documentElement.classList.add("js");/* rocket loader */\n';
        for (const [label, o, re] of [
          ['Rocket Loader rewrote the script', { res: page({ html: pageHtml({ scripts: [rewritten] }) }) }, /script-src does not match the page's executable inline scripts/],
          ['the JSON-LD hash in script-src', { res: page({ headers: { 'content-security-policy': CSP(`${hash(SCRIPT)} ${hash(LD)}`) } }) }, /script-src allows the JSON-LD block/],
          ['an injected script', { res: page({ html: pageHtml({ scripts: [SCRIPT, 'window.zaraz={}'] }) }) }, /script-src does not match the page's executable inline scripts/],
          ['unsafe-inline', { res: page({ headers: { 'content-security-policy': CSP(`${hash(SCRIPT)} 'unsafe-inline'`) } }) }, /script-src does not match/],
          ['an external script', { res: page({ html: pageHtml({ body: '<script src="/cdn-cgi/scripts/x/cloudflare-static/rocket-loader.min.js"></script>' }) }) }, /\/cdn-cgi\//],
          ['email obfuscation', { res: page({ html: pageHtml({ body: '<a href="/cdn-cgi/l/email-protection">x</a>' }) }) }, /\/cdn-cgi\//],
          ['a cookie', { res: page({ headers: { 'set-cookie': '__cf_bm=abc; path=/' } }) }, /set-cookie/],
          ['X-Robots-Tag', { res: page({ headers: { 'x-robots-tag': 'noindex' } }) }, /x-robots-tag: noindex/],
          ['no Clear-Site-Data', { res: page({ headers: { 'clear-site-data': null } }) }, /clear-site-data: missing/],
          ['no frame-src', { res: page({ headers: { 'content-security-policy': CSP(hash(SCRIPT), null) } }) }, /no frame-src/],
          ['no CSP', { res: page({ headers: { 'content-security-policy': null } }) }, /no content-security-policy/],
          ['a cache-control rewritten', { res: page({ headers: { 'cache-control': 'public, max-age=14400' } }) }, /cache-control: public, max-age=14400 \(not no-cache\)/],
          ['no ETag', { res: page({ headers: { etag: null } }) }, /no ETag/],
          ['bytes that are not its ETag\'s (rewritten in front)', { res: page({ headers: { etag: '"0123456789abcdef0123456789abcdef"' } }) }, /not the page the gateway sent \(its ETag names another SHA-256\)/],
          ['an ETag the gateway never sends', { res: page({ headers: { etag: 'W/"cf-1234"' } }) }, /not the page the gateway sent/],
          ['no X-Frame-Options', { res: page({ headers: { 'x-frame-options': null } }) }, /x-frame-options: missing/],
          ['a cached page', { res: page({ headers: { 'cf-cache-status': 'HIT' } }) }, /cf-cache-status: HIT/],
          ['not through Cloudflare', { res: page({ headers: { 'cf-ray': null } }) }, /no cf-ray/],
          ['not HTML', { res: page({ headers: { 'content-type': 'text/plain' } }) }, /content-type text\/plain/],
          ['no pins in featured.json', { files: {} }, /featured\.json holds no pin/],
          ['a cached picture', { pic: picture({ second: { 'cf-cache-status': 'HIT' } }) }, /the picture .*cf-cache-status: HIT/],
          ['a picture that is not one', { pic: picture({ type: 'text/html' }) }, /the picture .*content-type text\/html/],
          ['a missing picture', { pic: picture({ status: 404 }) }, /the picture .*HTTP 404/],
        ] as const) {
          const f = await apex(o as Parameters<typeof apex>[0]);
          expect(f.status, label).toBe('fail');
          expect(f.detail, label).toMatch(re);
          expect(f.fix, label).toMatch(/Rocket Loader, Email Obfuscation and Zaraz off.*no cache exception/);
        }
      });

      it('a weak ETag (Cloudflare compressed it) of the same bytes passes', async () => {
        expect(await apex({ res: page({ headers: { etag: `W/${etagOf(pageHtml())}` } }) })).toMatchObject({ status: 'pass' });
      });

      it('workspace text never trips the checks: /cdn-cgi/ or a /_/featured/ name in a title, a description, an alt or a homepage (the real page) — only the page\'s own tags and its og:image count', async () => {
        const name = 'd'.repeat(32);
        const sneaky = `Old copy at my.example/cdn-cgi/ too; src=/cdn-cgi/x.js and /_/featured/${name}.png`;
        const item = (n: number, o: { picture: boolean }): FeaturedItem => {
          const projectId = `${n}`.repeat(12);
          const login = n === 1 ? 'alice' : 'bob';
          const card: SiteCard = { title: `Work ${n} /cdn-cgi/`, description: sneaky };
          if (o.picture) card.image = { path: 'og.png', index: 0, etag: `"${'e'.repeat(32)}"`, mime: 'image/png', width: 1200, height: 630, size: 4096, alt: sneaky };
          return {
            place: n,
            position: n,
            pin: PIN(1000 + n, projectId, n),
            login,
            slug: `work-${n}`,
            url: `https://${login}.halugraph.cc/work-${n}/`,
            origin: `https://${login}.halugraph.cc`,
            artist: login,
            homepage: 'https://my.example/cdn-cgi/l/email-protection',
            site: { userId: 1000 + n, projectId, slug: `work-${n}`, version: String(n).repeat(24), compile: '20261001-120000', publishedAt: '2026-10-01T12:00:00.000Z', bytes: 1000, files: 2, skipped: 0, sha256: '0'.repeat(64) },
            card,
            ...(o.picture ? { picture: `/_/featured/${'e'.repeat(32)}.png` } : {}),
          };
        };
        const real = (items: FeaturedItem[]) => () => {
          const pg = featuredPage({ items }, { publicUrl: 'https://halugraph.example', domain: 'halugraph.cc', apex: 'https://halugraph.cc' });
          return new Response(pg.body, { status: 200, headers: { ...pg.headers, 'cf-ray': '8abc-AMS', 'cf-cache-status': 'DYNAMIC' } });
        };
        // text cards only: no og:image, so no picture is fetched (the /_/featured/ name in the text is not one)
        const fetched: string[] = [];
        const base = pubDeps({ gatewayFiles: withPins, responses: { 'https://halugraph.cc/': real([item(1, { picture: false }), item(2, { picture: false })]) } });
        const r = await doctor({ ...base, fetch: ((url: string | URL, init?: RequestInit) => (fetched.push(String(url)), base.fetch(url, init))) as typeof fetch }, { configPath: '/etc/halugraph/cloud.yaml', probe: false });
        const f = find(r, 'e2e-publish-apex');
        expect(f, JSON.stringify(f)).toMatchObject({ status: 'pass', detail: 'the Featured page through Cloudflare (2 pins): no-cache, its script hash, no cookie; www.halugraph.cc 302' });
        expect(fetched.filter((u) => u.includes('/_/featured/'))).toEqual([]);
        // with a picture: the page's og:image is fetched, never a name in the text
        const fetched2: string[] = [];
        const pic = `https://halugraph.cc/_/featured/${'e'.repeat(32)}.png`;
        const base2 = pubDeps({ gatewayFiles: withPins, responses: { 'https://halugraph.cc/': real([item(1, { picture: true }), item(2, { picture: false })]), [pic]: picture() } });
        const r2 = await doctor({ ...base2, fetch: ((url: string | URL, init?: RequestInit) => (fetched2.push(String(url)), base2.fetch(url, init))) as typeof fetch }, { configPath: '/etc/halugraph/cloud.yaml', probe: false });
        expect(find(r2, 'e2e-publish-apex'), JSON.stringify(find(r2, 'e2e-publish-apex'))).toMatchObject({ status: 'pass', detail: expect.stringContaining('the picture twice, never cached') });
        expect(fetched2.filter((u) => u.includes('/_/featured/'))).toEqual([pic, pic]);
      });

      it('a 503 warns: the gateway can\'t tell which works to show (the site storage or the ACL)', async () => {
        const f = await apex({ res: () => new Response('busy', { status: 503, headers: { 'retry-after': '60', 'cf-ray': '8abc-AMS' } }) });
        expect(f).toMatchObject({ status: 'warn', detail: expect.stringContaining("the gateway can't tell which works to show: the site storage or the ACL"), fix: expect.stringMatching(/sites-dir.*acl/) });
        // without cf-ray it fails like any answer that did not pass Cloudflare
        expect((await apex({ res: () => new Response('busy', { status: 503 }) })).status).toBe('fail');
      });

      it('sites-dir: featured.json valid, missing, damaged, a link or not regular — content never printed; facts.publish.featured', async () => {
        const ok = await run({ gatewayFiles: withPins });
        expect(find(ok, 'sites-dir').status).toBe('pass');
        expect(ok.facts.publish).toMatchObject({ featured: 2 });
        const missing = await run({ gatewayFiles: {} });
        expect(find(missing, 'sites-dir').status).toBe('pass');
        expect(missing.facts.publish).toMatchObject({ featured: 0 });
        const SECRET = 'SECRET-PIN-LOGIN';
        for (const [label, read, re] of [
          ['not JSON', { ok: true, text: `{"schema":1,"pins":[${SECRET}` }, /featured\.json is not valid JSON/],
          ['another schema', { ok: true, text: JSON.stringify({ schema: 2, pins: [], note: SECRET }) }, /featured\.json has schema 2, not 1/],
          ['a bad pin', { ok: true, text: JSON.stringify({ schema: 1, pins: [{ ...PIN(1001, 'aaaaaaaaaaaa', 1), pinnedBy: `${SECRET}\u0007` }] }) }, /featured\.json: pin 1: /],
          ['a symbolic link', { ok: false, problem: 'link' }, /featured\.json is a symbolic link \(not followed\)/],
          ['a FIFO', { ok: false, problem: 'not-regular' }, /featured\.json is not a regular file \(not opened\)/],
          ['too large', { ok: false, problem: 'too-large' }, /featured\.json is larger than 64 MiB/],
        ] as const) {
          const r = await run({ gatewayFiles: { [SITES_FEATURED]: read as GatewayFile } });
          const f = find(r, 'sites-dir');
          expect(f.status, label).toBe('fail');
          expect(f.detail, label).toMatch(re);
          expect(f.fix, label).toMatch(/restore featured\.json, or delete it \(every pin is lost\)/);
          expect(f.fix, label).not.toMatch(/rebuild-index/);
          expect(JSON.stringify(r), label).not.toContain(SECRET);
          expect(r.facts.publish, label).toMatchObject({ featured: null });
        }
        // the doctor's rule is the store's: featuredTextProblem decides
        const text = JSON.stringify({ schema: 1, pins: [PIN(1001, 'aaaaaaaaaaaa', 1), PIN(1001, 'aaaaaaaaaaaa', 2)] });
        expect(featuredTextProblem(text)).not.toBeNull();
        expect(find(await run({ gatewayFiles: { [SITES_FEATURED]: { ok: true, text } } }), 'sites-dir').detail).toContain(`${SITES}/${featuredTextProblem(text)}`);
      });

      it('publish-config with access: everyone names the Featured page while pins exist', async () => {
        const everyone = { ...pubConfig, publish: { ...PUB, access: 'everyone' } } as CloudConfig;
        const r = await run({ gatewayFiles: withPins, loadConfig: async () => everyone, responses: { 'https://halugraph.cc/': page(), [`https://halugraph.cc${PICTURE}`]: picture() } });
        expect(find(r, 'publish-config')).toMatchObject({ status: 'warn', detail: expect.stringContaining("every user's site is one site — §13.13, and the Featured page shows works under halugraph.cc itself (§13.16)") });
        const none = await run({ gatewayFiles: {}, loadConfig: async () => everyone });
        expect(find(none, 'publish-config').detail).not.toContain('Featured page');
      });
    });

    it('e2e-publish-site: the probe fetched twice — 200, cache-control no-cache exactly, the same ETag, never a HIT, cf-ray, no set-cookie, nosniff', async () => {
      const probe = async (answers: () => Response) => find(await run({ responses: { [PROBE]: answers } }), 'e2e-publish-site');
      for (const [label, answers, re] of [
        ['a HIT on the second fetch', probeAnswers({ second: { 'cf-cache-status': 'HIT' } }), /cf-cache-status: HIT/],
        ['Browser Cache TTL rewrote cache-control', probeAnswers({ first: { 'cache-control': 'public, max-age=14400' } }), /cache-control: public, max-age=14400 \(not no-cache\)/],
        ['another ETag the second time', probeAnswers({ second: { etag: '"other"' } }), /the ETag changed/],
        ['a challenge cookie', probeAnswers({ second: { 'set-cookie': '__cf_bm=abc; path=/; domain=.halugraph.cc' } }), /set-cookie/],
        ['not through Cloudflare', probeAnswers({ first: { 'cf-ray': '' } }), /no cf-ray/],
        ['no nosniff', probeAnswers({ first: { 'x-content-type-options': '' } }), /nosniff/],
        ['a 404', probeAnswers({ status: 404 }), /HTTP 404/],
      ] as const) {
        const f = await probe(answers);
        expect(f.status, label).toBe('fail');
        expect(f.detail, label).toMatch(re);
        expect(f.fix, label).toMatch(/\* record.*bypass cache.*Respect Existing Headers.*challenge/);
      }
    });

    it('sites-dir fails on a wrong folder: a link, not a folder, 0755, another owner than data_dir; a missing one only warns (the gateway makes it)', async () => {
      const dir = async (info: FileInfo | null) => find(await run({ files: { [SITES]: info } }), 'sites-dir');
      expect(await dir({ uid: 999, mode: 0o120777, size: 1, isFile: false, isSymlink: true })).toMatchObject({ status: 'fail', detail: expect.stringMatching(/is a symbolic link/) });
      expect(await dir({ uid: 999, mode: 0o100600, size: 1, isFile: true })).toMatchObject({ status: 'fail', detail: expect.stringMatching(/is not a folder/) });
      expect(await dir({ uid: 999, mode: 0o40755, size: 4096, isFile: false, isDir: true })).toMatchObject({ status: 'fail', detail: expect.stringMatching(/mode 0755/), fix: expect.stringMatching(/chmod 0700/) });
      expect(await dir({ uid: 0, mode: 0o40700, size: 4096, isFile: false, isDir: true })).toMatchObject({ status: 'fail', detail: expect.stringMatching(/owned by uid 0, data_dir by uid 999/) });
      expect(await dir(null)).toMatchObject({ status: 'warn', detail: expect.stringMatching(/not made yet/), fix: expect.stringMatching(/restart halugraph-gateway\.service/) });
    });

    it('sites-dir fails on a damaged index or blocks file, never printing its content', async () => {
      const SECRET = 'hunter2-SECRET-CONTENT';
      for (const [label, file, read, re] of [
        ['index not JSON', 'index.json', { ok: true, text: `{"schema":1,"users":{${SECRET}` }, /index\.json is not a valid site index \(not JSON\)/],
        ['index of another schema', 'index.json', { ok: true, text: JSON.stringify({ schema: 2, users: {}, note: SECRET }) }, /index\.json is not a valid site index \(schema is not 1\)/],
        ['a site without bytes', 'index.json', { ok: true, text: JSON.stringify({ schema: 1, users: { '1': { login: SECRET, sites: { x: { version: SECRET } } } } }) }, /a site has no byte count/],
        ['index a symbolic link', 'index.json', { ok: false, problem: 'link' }, /index\.json is a symbolic link/],
        ['index a FIFO', 'index.json', { ok: false, problem: 'not-regular' }, /index\.json is not a regular file/],
        ['index too large', 'index.json', { ok: false, problem: 'too-large' }, /index\.json is larger than 64 MiB/],
        ['blocks not JSON', 'blocks.json', { ok: true, text: SECRET }, /blocks\.json is not a valid blocks file \(not JSON\)/],
        ['blocks without users', 'blocks.json', { ok: true, text: JSON.stringify({ schema: 1, users: [SECRET] }) }, /blocks\.json is not a valid blocks file/],
      ] as const) {
        const r = await run({ gatewayFiles: { [`${SITES}/${file}`]: read as GatewayFile } });
        const f = find(r, 'sites-dir');
        expect(f.status, label).toBe('fail');
        expect(f.detail, label).toMatch(re);
        expect(f.fix, label).toMatch(/halugraph-cloud sites rebuild-index/);
        expect(JSON.stringify(r), label).not.toContain(SECRET);
      }
    });

    it('sites-dir: a missing index with snapshots in v/ is damaged (nothing served, nothing deleted); without snapshots it is an empty index; blocks.json may be missing', async () => {
      const lost = find(await run({ gatewayFiles: { [`${SITES}/index.json`]: { ok: false, problem: 'missing' } } }), 'sites-dir');
      expect(lost).toMatchObject({ status: 'fail', detail: expect.stringMatching(/index\.json is missing while v\/ holds 3 snapshots/), fix: expect.stringMatching(/restore index\.json.*halugraph-cloud sites rebuild-index/) });
      const empty = await run({ gatewayFiles: { [`${SITES}/index.json`]: { ok: false, problem: 'missing' } }, vEntries: null });
      expect(find(empty, 'sites-dir').status).toBe('pass');
      expect(empty.facts.publish).toMatchObject({ users: 0, sites: 0, bytes: 0, quarantinedBytes: 0 });
      expect(find(empty, 'publish-config').detail).toMatch(/0 sites, 0\.0 MB$/);
      expect(find(await run({ gatewayFiles: { [`${SITES}/index.json`]: { ok: false, problem: 'missing' } }, vEntries: [] }), 'sites-dir').status).toBe('pass');
      expect(find(await run({ gatewayFiles: { [`${SITES}/blocks.json`]: { ok: false, problem: 'missing' } } }), 'sites-dir').status).toBe('pass');
    });

    it('sites-dir warns on little free space (store.host_min_free_gb) or inodes (2 × max_site_files + 10 000)', async () => {
      const low = await run({ statfs: async () => ({ bavail: (50 * GIB) / 4096, bsize: 4096, ffree: 1_000_000 }) });
      expect(find(low, 'sites-dir')).toMatchObject({ status: 'warn', detail: expect.stringMatching(/50\.0 GB free on \/var\/lib\/halugraph \(store\.host_min_free_gb is 100\)/), fix: expect.stringMatching(/free disk/) });
      const inodes = await run({ statfs: async () => ({ bavail: (500 * GIB) / 4096, bsize: 4096, ffree: 19_999 }) });
      expect(find(inodes, 'sites-dir')).toMatchObject({ status: 'warn', detail: expect.stringMatching(/19999 free inodes on \/var\/lib\/halugraph \(a publish needs 20000\)/) });
      expect(find(await run({ statfs: async () => ({ bavail: (500 * GIB) / 4096, bsize: 4096, ffree: 20_000 }) }), 'sites-dir').status).toBe('pass');
    });

    it('sitesIndexSummary: users with sites, sites, bytes and the quarantined versions (24 hex only); problems never quote the file', () => {
      expect(sitesIndexSummary(INDEX)).toEqual({ ok: true, users: 1, sites: 2, bytes: 4_000_000, quarantined: [VQ] });
      expect(sitesIndexSummary(JSON.stringify({ schema: 1, users: {}, retired: [], quarantined: [] }))).toEqual({ ok: true, users: 0, sites: 0, bytes: 0, quarantined: [] });
      // what the gateway's store refuses is damaged here too (a missing list; see the next test)
      expect(sitesIndexSummary(JSON.stringify({ schema: 1, users: {} }))).toMatchObject({ ok: false });
      // a version that is not 24 hex is never used as a path: the index is damaged
      const q = JSON.parse(INDEX).quarantined[0];
      for (const version of ['../../etc', VQ.toUpperCase()]) {
        const r = sitesIndexSummary(JSON.stringify({ schema: 1, users: {}, retired: [], quarantined: [{ ...q, version }] }));
        expect(r).toMatchObject({ ok: false });
        expect(JSON.stringify(r)).not.toContain('etc');
      }
      for (const [text, problem] of [
        ['nope', 'not JSON'],
        ['[]', 'not an object'],
        ['{"users":{}}', 'schema is not 1'],
        ['{"schema":1}', '"users" is not an object'],
        ['{"schema":1,"users":[]}', '"users" is not an object'],
        ['{"schema":1,"users":{"1":7}}', 'a user entry is not an object'],
        ['{"schema":1,"users":{"1":{"sites":[]}}}', 'the sites of a user are not an object'],
        ['{"schema":1,"users":{"1":{"sites":{"p":{"bytes":-1}}}}}', 'a site has no byte count'],
        ['{"schema":1,"users":{"1":{"sites":{"p":{"bytes":"9"}}}}}', 'a site has no byte count'],
        ['{"schema":1,"users":{},"retired":{}}', '"retired" is not a list'],
        ['{"schema":1,"users":{},"quarantined":[7]}', '"quarantined" is not a list of snapshots'],
      ] as const) {
        expect(sitesIndexSummary(text), text).toEqual({ ok: false, problem });
      }
      expect(sitesBlocksProblem(BLOCKS)).toBeNull();
      expect(sitesBlocksProblem(JSON.stringify({ schema: 1, users: {} }))).toBeNull();
      for (const [text, problem] of [
        ['x', 'not JSON'],
        ['{"schema":2,"users":{}}', 'schema is not 1'],
        ['{"schema":1,"users":{"1":"x"}}', 'a block is not an object'],
      ] as const) {
        expect(sitesBlocksProblem(text), text).toBe(problem);
      }
    });

    // the doctor must call damaged exactly what the gateway's site store calls damaged (src/cloud/gateway/sites.ts)
    it('sitesIndexSummary / sitesBlocksProblem agree with the site store: what it wrote passes, what it refuses fails (never quoting the file)', async () => {
      const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg doctor store ü-'));
      try {
        const { openSiteStore } = await import('./gateway/sites');
        let now = Date.parse('2026-10-01T12:00:00.000Z');
        const clock = { now: () => now };
        const s = await openSiteStore({ dataDir, clock, refreshMs: 0, log: () => undefined, publish: { maxSites: 10, maxSiteBytes: 1 << 20, maxSiteFiles: 100 } });
        const put = async (userId: number, projectId: string, slug: string, makeDefault: boolean) => {
          const st = await s.stage(userId, projectId);
          const body = Buffer.from(`<h1>${slug}</h1>`);
          await st.add('index.html', body.length, (async function* () {
            yield body;
          })());
          await st.seal({ slug, compile: '20261001-120000', skipped: 1 });
          return st.commit({ epoch: s.ofUser(userId).epoch, makeDefault, stillValid: async () => true });
        };
        await put(1001, 'aaaaaaaaaaaa', 'neon-synth', true);
        await put(1001, 'aaaaaaaaaaaa', 'neon-synth', true); // a republish: the old version retired
        await put(1001, 'bbbbbbbbbbbb', 'drums', false);
        await put(1002, 'cccccccccccc', 'spam', false);
        await s.unpublish(1002, 'cccccccccccc', 'admin', { by: 'alice', reason: 'phishing' }); // quarantined
        await s.block(1002, 'alice', 'phishing');
        now += 60_000;
        // a host change and an orphan, as the sweep records them (the first sweep learns the logins)
        const profile = (id: number, login: string, projects: Record<string, unknown>) => ({ id, login, projects }) as never;
        await s.sweep([profile(1001, 'alice', { aaaaaaaaaaaa: { id: 'aaaaaaaaaaaa', slug: 'neon-synth' }, bbbbbbbbbbbb: { id: 'bbbbbbbbbbbb', slug: 'drums' } }), profile(1002, 'bob', {})]);
        await s.sweep([profile(1001, 'alice2', { aaaaaaaaaaaa: { id: 'aaaaaaaaaaaa', slug: 'neon-synth' } }), profile(1002, 'bob', {})]);
        await s.close();
        const index = await fsp.readFile(path.join(dataDir, 'sites', 'index.json'), 'utf8');
        expect(index).toContain('previousLogin');
        expect(index).toContain('orphaned');
        expect(sitesIndexSummary(index)).toMatchObject({ ok: true, users: 1, sites: 2 });
        expect(sitesBlocksProblem(await fsp.readFile(path.join(dataDir, 'sites', 'blocks.json'), 'utf8'))).toBeNull();
      } finally {
        await fsp.rm(dataDir, { recursive: true, force: true });
      }
      // what the store refuses (it would serve nothing, 503): the doctor fails it too, and never quotes the file
      const secret = 'SECRET-CONTENT';
      const good = JSON.parse(INDEX);
      const variants: unknown[] = [
        { ...good, retired: undefined },
        { ...good, quarantined: undefined },
        { ...good, retired: [{ version: 'd'.repeat(24), since: '2026-10-01T12:00:00.000Z' }] },
        { ...good, users: { '1001': { ...good.users['1001'], login: undefined } } },
        { ...good, users: { '1001': { ...good.users['1001'], sites: { aaaaaaaaaaaa: { ...good.users['1001'].sites.aaaaaaaaaaaa, sha256: secret } } } } },
        { ...good, users: { [secret]: good.users['1001'] } },
        { ...good, quarantined: [{ ...good.quarantined[0], reason: 7 }] },
      ];
      for (const v of variants) {
        const r = sitesIndexSummary(JSON.stringify(v));
        expect(r.ok, JSON.stringify(v).slice(0, 200)).toBe(false);
        expect(JSON.stringify(r)).not.toContain(secret);
      }
      expect(sitesBlocksProblem(JSON.stringify({ schema: 1, users: { '1002': { by: 'alice', at: '2026-10-01T12:00:00.000Z' } } }))).not.toBeNull();
      expect(sitesBlocksProblem(JSON.stringify({ schema: 1, users: { [secret]: { by: 'alice', at: '2026-10-01T12:00:00.000Z', reason: 'x' } } }))).not.toContain(secret);
    });

    it('the real readGatewayFile: O_NOFOLLOW | O_NONBLOCK — a link is not followed, a FIFO is not waited on, only a regular file of at most maxBytes is read', async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg doctor sites ü-'));
      try {
        const file = path.join(root, 'index.json');
        await fsp.writeFile(file, '{"schema":1}');
        expect(await readGatewayFileNoFollow(file, 64)).toEqual({ ok: true, text: '{"schema":1}' });
        expect(await readGatewayFileNoFollow(file, 5)).toEqual({ ok: false, problem: 'too-large' });
        expect(await readGatewayFileNoFollow(path.join(root, 'missing.json'), 64)).toEqual({ ok: false, problem: 'missing' });
        const link = path.join(root, 'link.json');
        await fsp.symlink(file, link);
        expect(await readGatewayFileNoFollow(link, 64)).toEqual({ ok: false, problem: 'link' });
        const fifo = path.join(root, 'fifo.json');
        execFileSync('mkfifo', [fifo]);
        expect(await readGatewayFileNoFollow(fifo, 64)).toEqual({ ok: false, problem: 'not-regular' });
        expect(await readGatewayFileNoFollow(root, 64)).toEqual({ ok: false, problem: 'not-regular' });
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    // (spec §13.14 og pictures; the same rule as readGatewayFile) a FIFO planted at og/editor.png never hangs the doctor
    it('the real readBytes (the og pictures): a FIFO is not waited on, a link is not followed', async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg doctor og ü-'));
      try {
        const fifo = path.join(root, 'editor.png');
        execFileSync('mkfifo', [fifo]);
        const hung = Symbol('hung');
        const r = await Promise.race([readBytesNoFollow(fifo, 64), new Promise((resolve) => setTimeout(() => resolve(hung), 3000))]);
        expect(r).toBeNull();
        const file = path.join(root, 'real.png');
        await fsp.writeFile(file, 'abc');
        expect(Buffer.from((await readBytesNoFollow(file, 64))!).toString()).toBe('abc');
        await fsp.symlink(file, path.join(root, 'link.png'));
        expect(await readBytesNoFollow(path.join(root, 'link.png'), 64)).toBeNull();
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    }, 10_000);

    it('the real listDir and treeBytes never follow a link: names of a real folder only, sizes of regular files (lstat), bounded', async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg doctor tree ü-'));
      try {
        const v = path.join(root, 'v');
        await fsp.mkdir(path.join(v, VQ, 'f', 'sub'), { recursive: true });
        await fsp.writeFile(path.join(v, VQ, 'f', '0'), Buffer.alloc(700));
        await fsp.writeFile(path.join(v, VQ, 'f', 'sub', '1'), Buffer.alloc(77));
        const outside = path.join(root, 'outside');
        await fsp.mkdir(outside);
        await fsp.writeFile(path.join(outside, 'big'), Buffer.alloc(10_000));
        await fsp.symlink(outside, path.join(v, VQ, 'f', 'linked-dir'));
        await fsp.symlink(path.join(outside, 'big'), path.join(v, VQ, 'f', 'linked-file'));
        expect((await listDirNoFollow(v))?.sort()).toEqual([VQ]);
        expect(await listDirNoFollow(path.join(root, 'missing'))).toBeNull();
        await fsp.symlink(v, path.join(root, 'v-link'));
        expect(await listDirNoFollow(path.join(root, 'v-link'))).toBeNull();
        expect(await treeBytesNoFollow(path.join(v, VQ, 'f'), 100)).toBe(777);
        expect(await treeBytesNoFollow(path.join(v, VQ, 'f'), 2)).toBeNull();
        expect(await treeBytesNoFollow(path.join(root, 'v-link'), 100)).toBeNull();
        expect(await treeBytesNoFollow(path.join(root, 'missing'), 100)).toBeNull();
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it('the real tlsPeer: what a handshake without a client certificate got, and the certificate the server presented', async () => {
      const keyFile = path.join(dir, 'k-tlspeer.pem');
      const crtFile = path.join(dir, 'c-tlspeer.pem');
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', crtFile, '-days', '30', '-subj', '/CN=halugraph.cc', '-addext', 'subjectAltName=DNS:halugraph.cc,DNS:*.halugraph.cc'], { stdio: 'ignore' });
      const [key, crt] = await Promise.all([fsp.readFile(keyFile), fsp.readFile(crtFile, 'utf8')]);
      const serve = async (o: { requestCert?: boolean; answer?: string }) => {
        const server = tls.createServer({ key, cert: crt, requestCert: o.requestCert ?? false, rejectUnauthorized: o.requestCert ?? false, ca: o.requestCert ? [crt] : undefined }, (s) => {
          s.on('error', () => undefined);
          s.once('data', () => s.end(o.answer ?? 'HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n'));
        });
        server.on('tlsClientError', () => undefined);
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
        return { server, port: (server.address() as { port: number }).port };
      };
      const fp = new X509Certificate(crt).fingerprint256;
      const cases = [
        [{ requestCert: true }, 'refused'],
        [{ answer: 'HTTP/1.1 403 Forbidden\r\nContent-Type: text/html; charset=iso-8859-1\r\nContent-Length: 0\r\n\r\n' }, 'forbidden'],
        [{}, 'answered'],
      ] as const;
      for (const [o, answer] of cases) {
        const { server, port } = await serve(o);
        try {
          expect(await tlsPeerProbe({ host: '127.0.0.1', port, servername: 'halugraph.cc' }), answer).toEqual({ answer, fingerprint256: fp });
        } finally {
          await new Promise((r) => server.close(r));
        }
      }
      // nothing listening
      const { server, port } = await serve({});
      await new Promise((r) => server.close(r));
      expect(await tlsPeerProbe({ host: '127.0.0.1', port, servername: 'halugraph.cc' })).toEqual({ answer: 'unreachable', fingerprint256: null });
      expect(typeof realDoctorDeps().tlsPeer).toBe('function');
    });

    it('doctor --json prints facts.publish', async () => {
      let out = '';
      await runDoctor(['--json', '--no-probe'], pubDeps(), (s) => (out += s));
      expect(JSON.parse(out).facts.publish).toMatchObject({ domain: 'halugraph.cc', sites: 2 });
    });
  });

  it("(spec §13.4) the probe workspace installs and checks both trees — the downlink on its own bridge before its target exists, the uplink inside the target container's namespace after it started — this host's tc against the parser", async () => {
    const runDir = path.join(dir, 'probe-run-tc');
    const h = fakeTc({ bridges: /^hlg[0-9]+$/, sandboxes: dockerSandboxes(fake) });
    /** Every command with the number of Docker requests made before it: one timeline. */
    const timeline: { line: string; requests: number }[] = [];
    const via = (inner: ReturnType<typeof fakeTc>) => Object.assign(recordingRunner((f, a) => (timeline.push({ line: [f, ...a].join(' '), requests: fake.requests.length }), inner.runner.run(f, a))), { tc: inner });
    const runner = via(h);
    const probe = (cfg: CloudConfig, netNeeded?: NetCapsNeeded, r = runner) =>
      probeWorkspace(createDockerClient(fake.socketPath), cfg, { lanGateway: async () => '192.168.1.1', runner: r, netnsIdentity: r.tc.identity }, { runDir, hostAddrs: ['203.0.113.7'], random: () => Buffer.from([0, 0, 0, 5]), ...(netNeeded ? { netNeeded } : {}) });
    const netLimits = (f: Finding[]) => f.find((x) => x.id === 'probe:net-limits');
    const limits = (caps: { netDownMbit?: number; netUpMbit?: number }) => ({ quotaGb: 50, cpus: 4, memoryGb: 6, pids: 2048, tmpGb: 2, maxProjects: 20, maxRunningProjects: 4, maxAttachmentMb: 50, ...caps });
    // this config has no `limits` at all (like docker.real.test.ts's root probe): both directions at 100 / 20, none needed
    expect('limits' in config).toBe(false);
    expect(netLimits(await probe(config))).toEqual({
      id: 'probe:net-limits',
      status: 'pass',
      title: 'probe workspace: network limits (tc on its bridge and inside its container)',
      detail: "downlink: installed and checked on hlg900005 at 100 Mbit/s; uplink: installed and checked on eth0 of hlg-ws-900005 at 20 Mbit/s (inside its network namespace) — this host's tc, read by wsd's parser",
    });
    // the order: the bridge's tree after the target's network, before its container; the uplink after the target
    // started and was inspected (its SandboxKey), before the prober exists
    const req = (method: string, re: RegExp, name?: string) => fake.requests.findIndex((r) => r.method === method && re.test(r.path) && (name === undefined || r.query.name === name));
    const netCreated = req('POST', /^\/networks\/create$/);
    const created = req('POST', /^\/containers\/create$/, 'hlg-ws-900005');
    const started = req('POST', /^\/containers\/[^/]+\/start$/);
    const down = timeline.find((c) => c.line.startsWith('tc qdisc add dev hlg900005 root'))!;
    const up = timeline.find((c) => / tc qdisc add dev eth0 root /.test(c.line))!;
    expect(down.requests).toBeGreaterThan(netCreated);
    expect(down.requests).toBeLessThanOrEqual(created);
    expect(fake.requests[started + 1]).toMatchObject({ method: 'GET', path: expect.stringMatching(/^\/containers\/[^/]+\/json$/) });
    expect(up.requests).toBeGreaterThan(started + 1);
    expect(up.requests).toBeLessThanOrEqual(req('POST', /^\/containers\/create$/, 'hlg-ws-900006'));
    expect(up.line).toMatch(/^nsenter --net=\/var\/run\/docker\/netns\/[0-9a-f]{12} tc qdisc add dev eth0 root handle 1: htb default 20$/);
    expect(runner.lines()).toEqual(
      expect.arrayContaining(['tc class add dev hlg900005 parent 1: classid 1:20 htb rate 100mbit ceil 100mbit burst 65536 cburst 65536 quantum 60000', expect.stringMatching(/^nsenter --net=\S+ tc class add dev eth0 parent 1: classid 1:20 htb rate 20mbit ceil 20mbit /)]),
    );
    expect(runner.lines().filter((l) => l.includes('ifb'))).toEqual([]);
    expect(h.qdiscShow('eth0')).toBe(FAKE_NIC_QDISC);
    // only net_down_mbit configured: the bridge at 30, the uplink still tested at 20
    runner.calls.length = 0;
    expect(netLimits(await probe({ ...config, limits: limits({ netDownMbit: 30 }) } as CloudConfig))).toMatchObject({ status: 'pass', detail: expect.stringMatching(/^downlink: installed and checked on hlg900005 at 30 Mbit\/s; uplink: installed and checked on eth0 of hlg-ws-900005 at 20 Mbit\/s/) });
    expect(runner.lines()).toEqual(
      expect.arrayContaining(['tc class add dev hlg900005 parent 1: classid 1:20 htb rate 30mbit ceil 30mbit burst 65536 cburst 65536 quantum 60000', expect.stringMatching(/^nsenter --net=\S+ tc class add dev eth0 parent 1: classid 1:20 htb rate 20mbit ceil 20mbit /)]),
    );
    // the uplink fails (Docker's key is not a namespace of the container's own): a warning while no uplink cap is
    // needed, a failure once one is (cloud.yaml, or what doctor found: an ACL override)
    fake.options.sandboxKey = () => 'default';
    expect(netLimits(await probe(config))).toMatchObject({
      status: 'warn',
      detail: expect.stringMatching(/^downlink: installed and checked on hlg900005 at 100 Mbit\/s; uplink: hlg-ws-900005 \(uplink\): Docker's SandboxKey "default" is not/),
      fix: expect.stringMatching(/before setting limits\.net_down_mbit \/ net_up_mbit/),
    });
    expect(netLimits(await probe({ ...config, limits: limits({ netUpMbit: 20 }) } as CloudConfig))).toMatchObject({ status: 'fail', fix: expect.stringMatching(/every workspace start with that limit fails the same way/) });
    expect(netLimits(await probe(config, { down: false, up: true }))).toMatchObject({ status: 'fail' });
    expect(netLimits(await probe(config, { down: true, up: false }))).toMatchObject({ status: 'warn' });
    delete fake.options.sandboxKey;
    // runsc: the uplink is not attempted (no nsenter at all)
    runner.calls.length = 0;
    const runsc = { ...config, docker: { ...config.docker, runtime: 'runsc' } } as CloudConfig;
    expect(netLimits(await probe(runsc))).toMatchObject({ status: 'warn', detail: expect.stringMatching(/^downlink: installed and checked on hlg900005 at 100 Mbit\/s; uplink: the uplink cap needs docker\.runtime: runc, not runsc/) });
    expect(runner.calls.filter((c) => c.file === 'nsenter')).toEqual([]);
    expect(netLimits(await probe({ ...runsc, limits: limits({ netUpMbit: 20 }) } as CloudConfig))).toMatchObject({ status: 'fail' });
    // the downlink fails (this host's tc refuses htb): per direction again
    const noHtb = via(fakeTc({ bridges: /^hlg[0-9]+$/, sandboxes: dockerSandboxes(fake), fail: (f, a) => (f === 'tc' && a.join(' ').startsWith('qdisc add dev hlg900005 root') ? { code: 2, stdout: '', stderr: 'Error: Specified qdisc kind is unknown.' } : undefined) }));
    const downFailed = netLimits(await probe(config, undefined, noHtb));
    expect(downFailed).toMatchObject({ status: 'warn', detail: expect.stringMatching(/^downlink: tc qdisc add dev hlg900005 root handle 1: htb default 20: Error: Specified qdisc kind is unknown\.; uplink: installed and checked/) });
    expect(netLimits(await probe({ ...config, limits: limits({ netDownMbit: 100 }) } as CloudConfig, undefined, noHtb))).toMatchObject({ status: 'fail' });
    // everything the probe made is gone
    expect(fake.networks.size).toBe(0);
    expect(fake.containers.size).toBe(0);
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

  describe('halugraph AI (spec §13.17 doctor): never calls Google, never prints the key', () => {
    const RUN = '/run/halugraph-wsd';
    const KEY_FILE = '/etc/halugraph/credentials/gemini-api-key';
    const KEY_LOADED = '/run/credentials/halugraph-ai.service/gemini-api-key';
    const UNIT_FILE = '/etc/systemd/system/halugraph-ai.service';
    const TMPFILES_FILE = '/etc/tmpfiles.d/halugraph.conf';
    const STATE = '/var/lib/halugraph-ai';
    /** Not a key: a marker that must never reach any output. */
    const SENTINEL = 'AIzaSy-hlg-doctor-SENTINEL-never-print-0123';
    const G_HALUGRAPH = 998;
    const G_AI = 997;
    const AI_UID = 997;
    /** Workspace 7's uid and gid (uid_base 2000000 + 7): the group of its ai/ folder. */
    const WS7_GID = 2000007;
    const aiCfg = { ...config, docker: { ...config.docker, wsdSocket: `${RUN}/wsd.sock` }, ai: AI_ON } as CloudConfig;
    const UNIT = '# halugraph AI broker (spec §13.17)\n[Service]\nUser=halugraph-ai\nGroup=halugraph-ai\nLoadCredential=gemini-api-key:/etc/halugraph/credentials/gemini-api-key\n';
    const TMPFILES = 'd /run/halugraph-wsd 0751 root halugraph -\nd /run/halugraph-wsd/ws 0711 root root -\n';
    const GROUP = `root:x:0:\nhalugraph:x:${G_HALUGRAPH}:\nhalugraph-ai:x:${G_AI}:halugraph\n`;
    const PASSWD = `root:x:0:0::/root:/bin/bash\nhalugraph:x:998:${G_HALUGRAPH}::/var/lib/halugraph:/usr/sbin/nologin\nhalugraph-ai:x:${AI_UID}:${G_AI}::/var/lib/halugraph-ai:/usr/sbin/nologin\n`;
    const STATUS = (groups: string) => `Name:\tnode\nUmask:\t0022\nState:\tS (sleeping)\nPid:\t1234\nUid:\t998\t998\t998\t998\nGid:\t998\t998\t998\t998\nGroups:\t${groups}\n`;
    const NET_UNIX = NET_UNIX_HEAD + unixRow('/run/systemd/private') + unixRow(`${RUN}/ws/7/ai/gemini.sock`) + unixRow(`${RUN}/ws/7/ai/gemini.sock`, { flags: '00000000', st: '03', inode: 88201 });
    const ROUTE = 'default via fe80::1 dev eno1 proto ra metric 100 expires 1797sec pref medium\n';
    const HELLO = (state: { on: true } | { on: false; reason: string } = { on: true }, over: { model?: string; models?: string[]; version?: string; local?: 'ready' | 'starting' | 'off' } = {}) =>
      encodeControlAnswer({ protocol: 1, version: over.version ?? '0.7.0', state, model: over.models?.[0] ?? over.model ?? 'gemini-3.8-flash', ...(over.models ? { models: over.models } : {}), day: '2026-10-01', ...(over.local ? { local: { state: over.local } } : {}) });
    const usageFile = (schema: number, day: string) =>
      JSON.stringify({ schema, day, total: { microUsd: 0, reservedMicroUsd: 0, requests: 0, chargedAsReserved: { requests: 0, microUsd: 0 }, estimateBelowActual: 0 }, users: {}, usedUp: { total: false, users: [] }, summarized: false, damaged: false });
    const dirInfo = (mode: number, uid = 0, gid = 0): FileInfo => ({ uid, gid, mode: 0o40000 | mode, size: 4096, isFile: false, isDir: true });
    const fileInfo = (mode: number, uid = 0, gid = 0): FileInfo => ({ uid, gid, mode: 0o100000 | mode, size: 44, isFile: true, isDir: false });
    const socketInfo: FileInfo = { uid: AI_UID, gid: G_AI, mode: 0o140666, size: 0, isFile: false, isDir: false, isSocket: true };
    const linkInfo: FileInfo = { uid: 0, gid: 0, mode: 0o120777, size: 9, isFile: false, isDir: false, isSymlink: true };
    type GatewayFile = Awaited<ReturnType<NonNullable<DoctorDeps['readGatewayFile']>>>;
    type AiOver = Parameters<typeof deps>[0] & {
      commands?: Record<string, CommandResult>;
      listing?: string[] | null;
      usage?: Record<string, GatewayFile>;
      hello?: () => Promise<string>;
      key?: string | null;
    };
    const IDS = ['ai-config', 'ai-service', 'cred:gemini-api-key', 'ai-broker', 'ai-groups', 'ai-run-dir', 'ai-ipv6', 'ai-usage'];
    const find = (r: Awaited<ReturnType<typeof doctor>>, id: string) => r.findings.find((f) => f.id === id)!;

    /** A healthy halugraph AI host; `o` changes a part. Every access is recorded (`seen`). */
    function aiDeps(o: AiOver = {}) {
      const { commands, listing, usage, hello, key, ...over } = o;
      const results: Record<string, CommandResult> = {
        'systemctl is-active halugraph-ai.service': { code: 0, stdout: 'active\n', stderr: '' },
        'systemctl is-enabled halugraph-ai.service': { code: 0, stdout: 'enabled\n', stderr: '' },
        'systemctl show --property=MainPID --value halugraph-gateway.service': { code: 0, stdout: '1234\n', stderr: '' },
        'getent ahostsv6 generativelanguage.googleapis.com': { code: 0, stdout: GETENT_V6, stderr: '' },
        'ip -6 route show default': { code: 0, stdout: ROUTE, stderr: '' },
        ...commands,
      };
      const runner = recordingRunner((f, a) => {
        const line = [f, ...a].join(' ');
        if (line in results) return results[line];
        // the slice check (not halugraph AI's)
        if (f === 'systemctl' && a[0] === 'show') return { code: 0, stdout: 'LoadState=loaded\nMemoryMax=23622320128\nTasksMax=16384\n', stderr: '' };
        return undefined;
      });
      const seen: { fn: string; path: string }[] = [];
      const files: Record<string, GatewayFile> = {
        [`${STATE}/usage-2026-10-01.json`]: { ok: true, text: usageFile(1, '2026-10-01') },
        [`${STATE}/usage-2026-09-30.json`]: { ok: true, text: usageFile(1, '2026-09-30') },
        ...usage,
      };
      const base = deps({
        loadConfig: async () => aiCfg,
        runner,
        aiControl: async (p: string, line: string) => {
          seen.push({ fn: 'aiControl', path: p });
          expect(parseControlRequest(line)).toEqual({ ok: true, request: { verb: 'hello' } });
          return (hello ?? (async () => HELLO()))();
        },
        wsdStatus: async () => [{ user: 1001, seq: 7 }],
        listDir: async (d: string) => (d === STATE ? (listing === undefined ? ['usage-2026-10-01.json', 'usage-2026-09-30.json', '.usage-2026-10-01.json.tmp', 'outbox.json', 'attachments.json', 'safety-salt'] : listing) : null),
        readGatewayFile: async (f: string) => files[f] ?? { ok: false, problem: 'missing' },
        ...over,
        files: {
          [RUN]: dirInfo(0o751, 0, G_HALUGRAPH),
          [`${RUN}/ws`]: dirInfo(0o711),
          // the broker owns it, the workspace's gid (uid_base 2000000 + 7) passes through: halugraph-ai:2000007 0710
          [`${RUN}/ws/7/ai`]: dirInfo(0o710, AI_UID, WS7_GID),
          [`${RUN}/ws/7/ai/gemini.sock`]: socketInfo,
          [KEY_FILE]: fileInfo(0o400),
          [KEY_LOADED]: fileInfo(0o400, AI_UID),
          [UNIT_FILE]: fileInfo(0o644),
          [TMPFILES_FILE]: fileInfo(0o644),
          [STATE]: dirInfo(0o700, AI_UID, G_AI),
          ...over.files,
        },
        texts: {
          '/etc/group': GROUP,
          '/etc/passwd': PASSWD,
          '/proc/1234/status': STATUS(`${G_AI} ${G_HALUGRAPH} `),
          '/proc/net/unix': NET_UNIX,
          [UNIT_FILE]: UNIT,
          [`${APP}/deploy/ornio/systemd/halugraph-ai.service`]: UNIT,
          [TMPFILES_FILE]: TMPFILES,
          [`${APP}/deploy/ornio/tmpfiles/halugraph.conf`]: TMPFILES,
          ...over.texts,
        },
        bytes: { [KEY_FILE]: key === null ? null : new TextEncoder().encode(key ?? `${SENTINEL}\n`), ...over.bytes },
      });
      // record every file access (lstat-only under ai/)
      const wrap = <A extends unknown[], R>(fn: string, f: ((p: string, ...a: A) => Promise<R>) | undefined) =>
        f &&
        (async (p: string, ...a: A): Promise<R> => {
          seen.push({ fn, path: p });
          return f(p, ...a);
        });
      const d: DoctorDeps = {
        ...base,
        fileInfo: wrap('lstat', base.fileInfo)!,
        readText: wrap('readText', base.readText)!,
        readBytes: wrap('readBytes', base.readBytes),
        readGatewayFile: wrap('readGatewayFile', base.readGatewayFile),
        listDir: wrap('listDir', base.listDir),
        treeBytes: wrap('treeBytes', base.treeBytes),
      };
      return { deps: d, runner, seen };
    }
    const run = async (o: AiOver = {}) => {
      const a = aiDeps(o);
      return { r: await doctor(a.deps, { configPath: '/etc/halugraph/cloud.yaml', probe: false }), ...a };
    };

    it('a healthy halugraph AI host passes every check (exit 0), with facts.ai; the key never reaches the output', async () => {
      const { r, deps: d } = await run();
      const bad = r.findings.filter((f) => f.status === 'fail' || f.status === 'warn');
      expect(bad, JSON.stringify(bad)).toEqual([]);
      expect(r.exitCode).toBe(0);
      for (const id of IDS) expect(find(r, id)?.status, id).toBe('pass');
      expect(find(r, 'ai-local')).toEqual({ id: 'ai-local', status: 'skip', title: "halugraph AI's local model (/run/halugraph-local/llm.sock)", detail: 'no ai.local in cloud.yaml' });
      expect(find(r, 'ai-config').detail).toBe("gemini-3.8-flash, thinking medium, access everyone; $5.00 per user and $15.00 in all per UTC day; today's price (from 2026-09-02): $0.75 input, $3.75 output, $0.075 cached input per 1M tokens; upstream_ip ipv6");
      expect(find(r, 'ai-service').detail).toBe("active, enabled; the release's unit");
      expect(find(r, 'cred:gemini-api-key').detail).toBe(`${KEY_FILE}: root 0400; loaded by the running service`);
      expect(find(r, 'ai-broker').detail).toBe('on: gemini-3.8-flash, day 2026-10-01 (UTC), broker 0.7.0');
      expect(find(r, 'ai-groups').detail).toBe('halugraph-ai (gid 997) lists halugraph; halugraph-ai is not in group halugraph; the running gateway (pid 1234) has the group');
      expect(find(r, 'ai-run-dir').detail).toBe(`${RUN} 0751 root:halugraph, ws/ 0711 root:root, ${TMPFILES_FILE} as released; the broker listens for #7`);
      expect(find(r, 'ai-ipv6').detail).toBe(`generativelanguage.googleapis.com: 2a00:1450:4001:82f::200a, 2a00:1450:4001:830::200a; ${ROUTE.trim()}`);
      expect(find(r, 'ai-usage').detail).toBe('halugraph-ai 0700; 2 usage files, none of a newer schema; nothing damaged today');
      expect(r.facts.ai).toEqual({
        model: 'gemini-3.8-flash',
        models: [{ model: 'gemini-3.8-flash', thinking: 'medium', price: P2026 }],
        thinking: 'medium',
        access: 'everyone',
        upstreamIp: 'ipv6',
        dailyBudgetMicroUsd: 5_000_000,
        totalBudgetMicroUsd: 15_000_000,
        day: '2026-10-01',
        price: P2026,
        service: 'active',
        enabled: true,
        broker: { protocol: 1, version: '0.7.0', state: { on: true }, model: 'gemini-3.8-flash', day: '2026-10-01' },
        ipv6: { addresses: ['2a00:1450:4001:82f::200a', '2a00:1450:4001:830::200a'], route: ROUTE.trim() },
        workspaces: [{ seq: 7, listening: true }],
        usage: { files: 2, damagedToday: [] },
      });
      // the JSON and the text output of halugraph-cloud doctor
      for (const json of [true, false]) {
        let out = '';
        await runDoctor([...(json ? ['--json'] : []), '--no-probe'], d, (s) => void (out += s));
        expect(out).toContain(json ? '"id": "cred:gemini-api-key"' : `PASS  credential gemini-api-key — ${KEY_FILE}: root 0400`);
        expect(out).not.toContain(SENTINEL);
        expect(out).not.toContain(SENTINEL.slice(0, 12));
      }
    });

    it('without ai: every halugraph AI check is skipped and nothing of halugraph AI is asked or read', async () => {
      const { r, runner, seen } = await run({ loadConfig: async () => ({ ...aiCfg, ai: null }) as CloudConfig });
      expect(find(r, 'ai-config')).toMatchObject({ status: 'skip', detail: 'halugraph AI is off (no ai: in cloud.yaml)' });
      for (const id of [...IDS.slice(1), 'ai-local']) expect(find(r, id), id).toMatchObject({ status: 'skip', detail: 'no ai: in cloud.yaml' });
      expect(runner.lines().filter((l) => /halugraph-ai|getent|ip -6|MainPID/.test(l))).toEqual([]);
      expect(seen.filter((s) => s.fn === 'aiControl' || /gemini|halugraph-ai|tmpfiles|\/ws(\/|$)|net\/unix|\/etc\/group/.test(s.path))).toEqual([]);
      expect(r.facts.ai).toBeUndefined();
      expect(r.exitCode).toBe(0);
      // absent (a configuration built in code) is the same
      const absent = await run({ loadConfig: async () => ({ ...aiCfg, ai: undefined }) as CloudConfig });
      expect(find(absent.r, 'ai-config').status).toBe('skip');
    });

    it('ai-config: no price for the model today fails (exit 1); daily_usd_per_user: 0 skips it, the other checks still run', async () => {
      const { r } = await run({ loadConfig: async () => ({ ...aiCfg, ai: { ...AI_ON, prices: [P2027] } }) as CloudConfig });
      expect(find(r, 'ai-config')).toMatchObject({ status: 'fail', detail: expect.stringMatching(/^no price for gemini-3\.8-flash on 2026-10-01/), fix: expect.stringContaining("add a prices entry (the owner confirms Google's prices)") });
      expect(r.exitCode).toBe(1);
      const off = await run({ loadConfig: async () => ({ ...aiCfg, ai: { ...AI_ON, dailyBudgetMicroUsd: 0 } }) as CloudConfig });
      expect(find(off.r, 'ai-config')).toMatchObject({ status: 'skip', detail: 'halugraph AI is off for everyone (daily_usd_per_user: 0)' });
      for (const id of IDS.slice(1)) expect(find(off.r, id).status, id).toBe('pass');
      const runsc = await run({ loadConfig: async () => ({ ...aiCfg, docker: { ...aiCfg.docker, runtime: 'runsc' } }) as CloudConfig });
      expect(find(runsc.r, 'ai-config')).toMatchObject({ status: 'warn', fix: expect.stringContaining('--host-uds=open') });
    });

    it('ai-service: the unit not installed, not active, or not the release\'s warns — with the fix', async () => {
      const missing = find((await run({ files: { [UNIT_FILE]: null } })).r, 'ai-service');
      expect(missing).toMatchObject({ status: 'warn', detail: `${UNIT_FILE} is not installed`, fix: expect.stringMatching(/^install it \(deploy\/ornio\/README\.md "halugraph AI", step 4\)/) });
      for (const state of ['failed', 'inactive', 'activating']) {
        const f = find((await run({ commands: { 'systemctl is-active halugraph-ai.service': { code: 3, stdout: `${state}\n`, stderr: '' } } })).r, 'ai-service');
        expect(f, state).toMatchObject({ status: 'warn', detail: expect.stringContaining(`systemctl is-active: ${state}`) });
        expect(f.fix, state).toMatch(/systemctl status halugraph-ai.*journalctl -u halugraph-ai/);
      }
      const differs = find((await run({ texts: { [UNIT_FILE]: `${UNIT}# edited by hand\n` } })).r, 'ai-service');
      expect(differs).toMatchObject({ status: 'warn', detail: expect.stringContaining(`${UNIT_FILE} differs from this release's deploy/ornio/systemd/halugraph-ai.service`), fix: expect.stringContaining('daemon-reload') });
      // a release without the unit (a build from the sources): nothing to compare
      const none = find((await run({ texts: { [`${APP}/deploy/ornio/systemd/halugraph-ai.service`]: null } })).r, 'ai-service');
      expect(none).toMatchObject({ status: 'pass', detail: 'active, enabled' });
    });

    it('cred:gemini-api-key: missing fails while the unit is enabled (it cannot start), else warns; the owner, the mode and the content are checked — the content is never shown', async () => {
      const enabled = find((await run({ files: { [KEY_FILE]: null } })).r, 'cred:gemini-api-key');
      expect(enabled).toMatchObject({ status: 'fail', detail: `${KEY_FILE} is missing: halugraph-ai.service cannot start`, fix: expect.stringContaining('0400') });
      const disabled = await run({ files: { [KEY_FILE]: null }, commands: { 'systemctl is-enabled halugraph-ai.service': { code: 1, stdout: 'disabled\n', stderr: '' }, 'systemctl is-active halugraph-ai.service': { code: 3, stdout: 'inactive\n', stderr: '' } } });
      expect(find(disabled.r, 'cred:gemini-api-key')).toMatchObject({ status: 'warn', detail: `${KEY_FILE} is missing (halugraph-ai.service is not enabled)` });
      for (const [info, detail] of [
        [fileInfo(0o400, 1000), 'uid 1000, mode 0400'],
        [fileInfo(0o440), 'uid 0, mode 0440'],
        [fileInfo(0o600), 'uid 0, mode 0600'],
        [fileInfo(0o000), 'uid 0, mode 0000'],
        [linkInfo, `${KEY_FILE} is not a regular file (not followed)`],
        [dirInfo(0o700), `${KEY_FILE} is not a regular file (not followed)`],
      ] as const) {
        const { r, seen } = await run({ files: { [KEY_FILE]: info } });
        expect(find(r, 'cred:gemini-api-key'), detail).toMatchObject({ status: 'fail', detail });
        // a key that is not root's 0400 regular file is not read
        expect(seen.filter((s) => s.path === KEY_FILE && s.fn !== 'lstat'), detail).toEqual([]);
      }
      for (const [key, problem] of [
        ['', 'is empty'],
        ['\n', 'is empty'],
        [`${SENTINEL}\u0007\n`, 'holds a control character'],
        [`${SENTINEL}\nsecond line ${SENTINEL}\n`, 'holds a control character'],
        [SENTINEL.repeat(13), 'has more than 512 bytes'],
      ] as const) {
        const { r, deps: d } = await run({ key });
        expect(find(r, 'cred:gemini-api-key'), problem).toMatchObject({ status: 'fail', detail: `${KEY_FILE} ${problem} (its content is not shown)` });
        let out = '';
        await runDoctor(['--json', '--no-probe'], d, (s) => void (out += s));
        await runDoctor(['--no-probe'], d, (s) => void (out += s));
        expect(JSON.stringify(r)).not.toContain(SENTINEL.slice(0, 12));
        expect(out, problem).not.toContain(SENTINEL.slice(0, 12));
      }
      expect(find((await run({ key: `${'k'.repeat(512)}\n` })).r, 'cred:gemini-api-key').status).toBe('pass');
      // unreadable although lstat said a file
      expect(find((await run({ key: null })).r, 'cred:gemini-api-key')).toMatchObject({ status: 'fail', detail: `${KEY_FILE} cannot be read` });
      // the running unit without its credential: warns; a stopped one need not have it
      const unloaded = find((await run({ files: { [KEY_LOADED]: null } })).r, 'cred:gemini-api-key');
      expect(unloaded).toMatchObject({ status: 'warn', detail: expect.stringContaining(`the running halugraph-ai.service has no ${KEY_LOADED}`) });
      const stopped = find((await run({ files: { [KEY_LOADED]: null }, commands: { 'systemctl is-active halugraph-ai.service': { code: 3, stdout: 'inactive\n', stderr: '' } } })).r, 'cred:gemini-api-key');
      expect(stopped).toMatchObject({ status: 'pass', detail: `${KEY_FILE}: root 0400` });
    });

    it('ai-broker: hello on the control socket — on passes with the day, off warns with the reason, no answer warns; a broker of another model or release warns', async () => {
      const seenOn = await run();
      expect(seenOn.seen.filter((s) => s.fn === 'aiControl')).toEqual([{ fn: 'aiControl', path: AI_CONTROL_SOCKET }]);
      const off = find((await run({ hello: async () => HELLO({ on: false, reason: 'no gemini-api-key credential' }) })).r, 'ai-broker');
      expect(off).toMatchObject({ status: 'warn', detail: 'off: no gemini-api-key credential', fix: expect.stringContaining('sudo systemctl restart halugraph-ai') });
      for (const [why, hello] of [
        ['refused', async () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED /run/halugraph-ai/control.sock'), { code: 'ECONNREFUSED' }))],
        ['malformed', async () => 'not json'],
        ['a refusal', async () => '{"ok":false,"error":"stopping","code":"busy"}'],
        ['a wrong shape', async () => '{"ok":true,"protocol":1}'],
      ] as const) {
        const f = find((await run({ hello })).r, 'ai-broker');
        expect(f, why).toMatchObject({ status: 'warn', detail: expect.stringMatching(/^the broker does not answer/), fix: expect.stringContaining('journalctl -u halugraph-ai') });
      }
      const model = find((await run({ hello: async () => HELLO({ on: true }, { model: 'gemini-3-pro-preview' }) })).r, 'ai-broker');
      expect(model).toMatchObject({ status: 'warn', detail: expect.stringContaining('the broker runs gemini-3-pro-preview, cloud.yaml says gemini-3.8-flash'), fix: expect.stringContaining('sudo systemctl restart halugraph-ai') });
      expect(find((await run({ hello: async () => HELLO({ on: true }, { models: ['gemini-3.8-flash'] }) })).r, 'ai-broker').status).toBe('pass');
      const models = find((await run({ hello: async () => HELLO({ on: true }, { models: ['gemini-3.8-flash', 'gemini-4-carbon'] }) })).r, 'ai-broker');
      expect(models).toMatchObject({ status: 'warn', detail: expect.stringContaining('the broker runs gemini-3.8-flash, gemini-4-carbon, cloud.yaml says gemini-3.8-flash'), fix: expect.stringContaining('sudo systemctl restart halugraph-ai') });
      const version = find((await run({ hello: async () => HELLO({ on: true }, { version: '0.6.0' }) })).r, 'ai-broker');
      expect(version).toMatchObject({ status: 'warn', detail: expect.stringContaining('the broker runs 0.6.0, this is 0.7.0') });
    });

    it('ai-groups: the group lists halugraph, the broker is not in group halugraph, the running gateway has the group', async () => {
      const cases: [string, Record<string, string | null>, 'fail' | 'warn' | 'pass', RegExp][] = [
        ['no group', { '/etc/group': `root:x:0:\nhalugraph:x:${G_HALUGRAPH}:\n` }, 'fail', /no group halugraph-ai/],
        ['no user', { '/etc/passwd': 'root:x:0:0::/root:/bin/bash\n' }, 'fail', /no user halugraph-ai/],
        ['halugraph not a member', { '/etc/group': `root:x:0:\nhalugraph:x:${G_HALUGRAPH}:\nhalugraph-ai:x:${G_AI}:\n` }, 'fail', /halugraph is not in group halugraph-ai: the gateway cannot reach the broker's control socket/],
        ['the broker in group halugraph', { '/etc/group': `root:x:0:\nhalugraph:x:${G_HALUGRAPH}:halugraph-ai\nhalugraph-ai:x:${G_AI}:halugraph\n` }, 'fail', /halugraph-ai is in group halugraph: the broker could reach wsd\.sock/],
        ['the broker\'s primary group halugraph', { '/etc/passwd': `root:x:0:0::/root:/bin/bash\nhalugraph-ai:x:${AI_UID}:${G_HALUGRAPH}::/:/usr/sbin/nologin\n` }, 'fail', /halugraph-ai is in group halugraph: the broker could reach wsd\.sock/],
        ['the gateway without it', { '/proc/1234/status': STATUS(`${G_HALUGRAPH} `) }, 'warn', /the running gateway \(pid 1234\) is not in group halugraph-ai yet/],
        ['no /etc/group', { '/etc/group': null }, 'fail', /\/etc\/group cannot be read/],
        // wsd's rule (passwdUserId): a line wsd does not take is no user for it — no workspace gets an ai/ folder
        ['a line wsd does not read', { '/etc/passwd': `root:x:0:0::/root:/bin/bash\nhalugraph-ai:x:${AI_UID}:${G_AI}\n` }, 'fail', /no user halugraph-ai/],
        ['uid 0', { '/etc/passwd': `root:x:0:0::/root:/bin/bash\nhalugraph-ai:x:0:${G_AI}::/:/usr/sbin/nologin\n` }, 'fail', /user halugraph-ai has uid 0: wsd makes no ai\/ folder for it/],
      ];
      for (const [name, texts, status, detail] of cases) {
        const f = find((await run({ texts })).r, 'ai-groups');
        expect(f.status, name).toBe(status);
        expect(f.detail, name).toMatch(detail);
        expect(f.fix, name).toBeTruthy();
      }
      expect(find((await run({ texts: { '/proc/1234/status': STATUS(`${G_HALUGRAPH} `) } })).r, 'ai-groups').fix).toMatch(/sudo systemctl restart halugraph-gateway\.service/);
      // the gateway not running (socket activation): it gets the group at its start
      const idle = find((await run({ commands: { 'systemctl show --property=MainPID --value halugraph-gateway.service': { code: 0, stdout: '0\n', stderr: '' } } })).r, 'ai-groups');
      expect(idle).toMatchObject({ status: 'pass', detail: expect.stringContaining('the gateway is not running (it gets the group at its start)') });
    });

    describe('ai-run-dir: lstat only — nothing under ai/ is ever followed, read, listed or connected to', () => {
      /** Nothing but an lstat under a workspace's ai/ folder (and none past a link). */
      const onlyLstatUnder = (seen: { fn: string; path: string }[], dir: string) => seen.filter((s) => s.path.startsWith(`${dir}/`) && s.fn !== 'lstat');

      it('wsd\'s run folder 0750 (an older wsd) warns; ws/ without others-x fails; ws/ missing fails', async () => {
        const old = find((await run({ files: { [RUN]: dirInfo(0o750, 0, G_HALUGRAPH) } })).r, 'ai-run-dir');
        expect(old).toMatchObject({ status: 'warn', detail: expect.stringContaining(`${RUN}: mode 0750, not 0751 root:halugraph`), fix: expect.stringContaining('restart halugraph-wsd') });
        const closed = await run({ files: { [`${RUN}/ws`]: dirInfo(0o700) } });
        expect(find(closed.r, 'ai-run-dir')).toMatchObject({ status: 'fail', detail: expect.stringContaining(`${RUN}/ws: mode 0700 — others cannot pass through it`), fix: expect.stringContaining(`chmod 0711 ${RUN}/ws`) });
        expect(closed.r.exitCode).toBe(1);
        for (const mode of [0o710, 0o750, 0o770]) expect(find((await run({ files: { [`${RUN}/ws`]: dirInfo(mode) } })).r, 'ai-run-dir').status, mode.toString(8)).toBe('fail');
        // others may pass but also list: a warning
        expect(find((await run({ files: { [`${RUN}/ws`]: dirInfo(0o755) } })).r, 'ai-run-dir')).toMatchObject({ status: 'warn', detail: expect.stringContaining(`${RUN}/ws: mode 0755, not 0711 root:root`) });
        const gone = find((await run({ files: { [`${RUN}/ws`]: null } })).r, 'ai-run-dir');
        expect(gone).toMatchObject({ status: 'fail', detail: expect.stringContaining(`${RUN}/ws is missing: halugraph-ai.service cannot start`), fix: expect.stringContaining('systemd-tmpfiles --create') });
        const linked = await run({ files: { [RUN]: linkInfo } });
        expect(find(linked.r, 'ai-run-dir')).toMatchObject({ status: 'fail', detail: expect.stringContaining(`${RUN} is not a directory (not followed)`) });
        expect(linked.seen.filter((s) => s.path.startsWith(`${RUN}/`))).toEqual([]);
      });

      it('per running workspace: ai/ 0710 halugraph-ai:<the workspace gid>, else a warning (an older wsd, or no user then: restarts get it); no listener warns naming #n', async () => {
        for (const [info, detail] of [
          // the older 0771 shape: the gateway's user (group halugraph-ai) could write there, every host account connect
          [dirInfo(0o771, 0, G_AI), '#7: ai/ is 0771 root:halugraph-ai, not 0710 halugraph-ai:2000007'],
          [dirInfo(0o711, 0, 0), '#7: ai/ is 0711 root:root, not 0710 halugraph-ai:2000007'],
          // closed by a wsd that found no user halugraph-ai at that start
          [dirInfo(0o700, 0, 0), '#7: ai/ is 0700 root:root, not 0710 halugraph-ai:2000007'],
          // another workspace's gid: that workspace's user could reach this one's socket
          [dirInfo(0o710, AI_UID, WS7_GID + 1), '#7: ai/ is 0710 halugraph-ai:2000008, not 0710 halugraph-ai:2000007'],
          [dirInfo(0o710, 0, WS7_GID), '#7: ai/ is 0710 root:2000007, not 0710 halugraph-ai:2000007'],
          [dirInfo(0o711, AI_UID, WS7_GID), '#7: ai/ is 0711 halugraph-ai:2000007, not 0710 halugraph-ai:2000007'],
          [dirInfo(0o730, AI_UID, WS7_GID), '#7: ai/ is 0730 halugraph-ai:2000007, not 0710 halugraph-ai:2000007'],
          [null, '#7: no ai/ folder'],
        ] as const) {
          const f = find((await run({ files: { [`${RUN}/ws/7/ai`]: info } })).r, 'ai-run-dir');
          expect(f, detail).toMatchObject({ status: 'warn', detail: expect.stringContaining(detail), fix: expect.stringContaining('restart the workspace') });
          expect(f.detail, detail).toContain('started by an older wsd, or before user halugraph-ai existed: restarts get it');
        }
        // a user wsd does not read (uid 0): restarts do not get it — the hint says where to look instead
        const noUser = find((await run({ texts: { '/etc/passwd': `root:x:0:0::/root:/bin/bash\nhalugraph-ai:x:0:${G_AI}::/:/usr/sbin/nologin\n` }, files: { [`${RUN}/ws/7/ai`]: null } })).r, 'ai-run-dir');
        expect(noUser.detail).toContain('#7: no ai/ folder (wsd reads no usable user halugraph-ai: see ai-groups)');
        expect(noUser.detail).not.toContain('restarts get it');
        const deaf = find((await run({ texts: { '/proc/net/unix': NET_UNIX_HEAD + unixRow('/run/systemd/private') } })).r, 'ai-run-dir');
        expect(deaf).toMatchObject({ status: 'warn', detail: expect.stringContaining('the broker does not listen for #7') });
        const gone = find((await run({ files: { [`${RUN}/ws/7/ai/gemini.sock`]: null } })).r, 'ai-run-dir');
        expect(gone).toMatchObject({ status: 'warn', detail: expect.stringContaining('#7: the broker listens on ai/gemini.sock, but the file is gone') });
        const notSocket = find((await run({ files: { [`${RUN}/ws/7/ai/gemini.sock`]: fileInfo(0o644, AI_UID) } })).r, 'ai-run-dir');
        expect(notSocket).toMatchObject({ status: 'warn', detail: expect.stringContaining('#7: ai/gemini.sock is not a socket') });
        // no workspace running: nothing per workspace
        expect(find((await run({ wsdStatus: async () => [] })).r, 'ai-run-dir').detail).toContain('no workspace running');
        // wsd does not answer: the folders of the workspaces are not checked (a warning)
        const silent = find((await run({ wsdStatus: async () => Promise.reject(new Error('connect ENOENT')) })).r, 'ai-run-dir');
        expect(silent).toMatchObject({ status: 'warn', detail: expect.stringContaining("wsd does not answer: the running workspaces' ai/ folders are not checked") });
      });

      it('a symbolic link at ai/gemini.sock is reported, never followed; a link at ai/ itself is not even looked through', async () => {
        const sock = await run({ files: { [`${RUN}/ws/7/ai/gemini.sock`]: linkInfo } });
        expect(find(sock.r, 'ai-run-dir')).toMatchObject({ status: 'warn', detail: expect.stringContaining('#7: ai/gemini.sock is a symbolic link (not followed)'), fix: expect.stringContaining('rm removes a link, never its target') });
        expect(onlyLstatUnder(sock.seen, `${RUN}/ws/7/ai`)).toEqual([]);
        expect(sock.seen.some((s) => s.path === `${RUN}/ws/7/ai/gemini.sock` && s.fn === 'lstat')).toBe(true);
        const ai = await run({ files: { [`${RUN}/ws/7/ai`]: linkInfo } });
        expect(find(ai.r, 'ai-run-dir')).toMatchObject({ status: 'warn', detail: expect.stringContaining('#7: ai/ is a symbolic link (not followed)') });
        // an lstat of ai/gemini.sock would follow the link at ai/: never made
        expect(ai.seen.filter((s) => s.path.startsWith(`${RUN}/ws/7/ai/`))).toEqual([]);
        // and the healthy host: lstat only under ai/
        expect(onlyLstatUnder((await run()).seen, `${RUN}/ws/7/ai`)).toEqual([]);
      });

      it('/etc/tmpfiles.d/halugraph.conf not installed or not the release\'s warns', async () => {
        const missing = find((await run({ files: { [TMPFILES_FILE]: null }, texts: { [TMPFILES_FILE]: null } })).r, 'ai-run-dir');
        expect(missing).toMatchObject({ status: 'warn', detail: expect.stringContaining(`${TMPFILES_FILE} is not installed`), fix: expect.stringContaining(`install -m 0644 /opt/halugraph/current/deploy/ornio/tmpfiles/halugraph.conf ${TMPFILES_FILE}`) });
        const differs = find((await run({ texts: { [TMPFILES_FILE]: 'd /run/halugraph-wsd 0750 root halugraph -\n' } })).r, 'ai-run-dir');
        expect(differs).toMatchObject({ status: 'warn', detail: expect.stringContaining(`${TMPFILES_FILE} differs from this release's deploy/ornio/tmpfiles/halugraph.conf`) });
      });
    });

    describe('ai-local (the local model): the folder, the group, the socket and the last known state', () => {
      const DIR = '/run/halugraph-local';
      const SOCK = `${DIR}/llm.sock`;
      const G_LOCAL = 996;
      const GROUP_L = `${GROUP}halugraph-local:x:${G_LOCAL}:\n`;
      const PASSWD_L = `${PASSWD}halugraph-local:x:995:${G_LOCAL}::/nonexistent:/usr/sbin/nologin\n`;
      const llm: FileInfo = { uid: 995, gid: G_LOCAL, mode: 0o140666, size: 0, isFile: false, isDir: false, isSocket: true };
      const localCfg = { ...aiCfg, ai: { ...AI_ON, local: { model: 'qwen4-35b-a3b', name: 'Qwen4 35B', contextTokens: 524288 } } } as CloudConfig;
      const local = async (o: AiOver = {}) => {
        const x = await run({
          loadConfig: async () => localCfg,
          hello: async () => HELLO({ on: true }, { local: 'ready' }),
          ...o,
          files: { [DIR]: dirInfo(0o770, AI_UID, G_LOCAL), [SOCK]: llm, ...o.files },
          texts: { '/etc/group': GROUP_L, '/etc/passwd': PASSWD_L, ...o.texts },
        });
        return { ...x, f: find(x.r, 'ai-local') };
      };

      it('passes when all is right; only lstat, never a connection of its own', async () => {
        const { f, r, seen } = await local();
        expect(f).toMatchObject({ status: 'pass', detail: `Qwen4 35B: ready; ${DIR} 0770 halugraph-ai:halugraph-local` });
        expect(r.facts.ai).toMatchObject({ local: { state: 'ready' } });
        expect(seen.filter((s) => s.path.startsWith(DIR)).every((s) => s.fn === 'lstat')).toBe(true);
        expect(seen.filter((s) => s.fn === 'aiControl')).toHaveLength(1);
      });

      it('warns, never fails, for what a computer that is off looks like', async () => {
        for (const [name, o, detail] of [
          ['off', { hello: async () => HELLO({ on: true }, { local: 'off' }) }, /cannot be reached/],
          ['starting', { hello: async () => HELLO({ on: true }, { local: 'starting' }) }, /not ready yet/],
          ['no socket', { files: { [SOCK]: null }, hello: async () => HELLO({ on: true }, { local: 'off' }) }, /no .*llm\.sock: the tunnel has not connected/],
          ['no folder', { files: { [DIR]: null } }, /\/run\/halugraph-local is missing/],
          ['no account', { texts: { '/etc/group': GROUP, '/etc/passwd': PASSWD } }, /no account halugraph-local/],
          ['a broker without it', { hello: async () => HELLO() }, /the broker runs without ai\.local/],
          ['no broker', { hello: async () => Promise.reject(new Error('connect ECONNREFUSED')) }, /state is not known/],
        ] as [string, AiOver, RegExp][]) {
          const { f, r } = await local(o);
          expect(f, name).toMatchObject({ status: 'warn', detail: expect.stringMatching(detail) });
          expect(f.fix, name).toBeTruthy();
          expect(r.exitCode, name).not.toBe(1);
        }
        expect((await local({ hello: async () => HELLO({ on: true }, { local: 'off' }) })).f.fix).toMatch(/^nothing, if that computer is off/);
      });

      it('fails for a folder, a group or a socket that lets in somebody else, or the wrong one', async () => {
        for (const [name, o, detail] of [
          ['setgid', { files: { [DIR]: dirInfo(0o2770, AI_UID, G_LOCAL) } }, /is 2770 halugraph-ai:halugraph-local, not 0770/],
          ['open to all', { files: { [DIR]: dirInfo(0o775, AI_UID, G_LOCAL) } }, /is 0775 /],
          ['closed to the tunnel', { files: { [DIR]: dirInfo(0o700, AI_UID, G_LOCAL) } }, /is 0700 /],
          ['the group of the gateway', { files: { [DIR]: dirInfo(0o770, AI_UID, G_AI) } }, /is 0770 halugraph-ai:halugraph-ai, not/],
          ['another owner', { files: { [DIR]: dirInfo(0o770, 0, G_LOCAL) } }, /is 0770 root:halugraph-local, not/],
          ['a link as folder', { files: { [DIR]: linkInfo } }, /is not a folder/],
          ['the gateway in the group', { texts: { '/etc/group': `${GROUP}halugraph-local:x:${G_LOCAL}:halugraph\n` } }, /halugraph is in group halugraph-local/],
          ['the gateway, by its primary group', { texts: { '/etc/passwd': PASSWD_L.replace(`halugraph:x:998:${G_HALUGRAPH}`, `halugraph:x:998:${G_LOCAL}`) } }, /halugraph is in group halugraph-local/],
          ['anybody else in the group', { texts: { '/etc/group': `${GROUP}halugraph-local:x:${G_LOCAL}:halugraph-local,www-data\n` } }, /www-data is in group halugraph-local/],
          ['a link as socket', { files: { [SOCK]: linkInfo } }, /llm\.sock is a symbolic link \(not followed\)/],
          ['a file as socket', { files: { [SOCK]: fileInfo(0o666, 995) } }, /llm\.sock is not a socket/],
          ['closed to the broker', { files: { [SOCK]: { ...llm, mode: 0o140600 } } }, /llm\.sock is 0600: the broker cannot connect/],
        ] as [string, AiOver, RegExp][]) {
          const { f, r } = await local(o);
          expect(f, name).toMatchObject({ status: 'fail', detail: expect.stringMatching(detail) });
          expect(f.fix, name).toBeTruthy();
          expect(r.exitCode, name).toBe(1);
        }
        // nothing is looked at through a link
        expect((await local({ files: { [DIR]: linkInfo } })).seen.some((s) => s.path === SOCK)).toBe(false);
      });
    });

    it('ai-ipv6: an IPv6 address for Google and an IPv6 default route — DNS and the routing table only; skipped for ipv4', async () => {
      const FIX = "this host has no IPv6 route to Google: set ai.upstream_ip: ipv4 (and restrict the key to this host's IPv4 address, which workspaces share), then sudo systemctl restart halugraph-ai";
      for (const [name, commands, detail] of [
        ['IPv4 only (mapped)', { 'getent ahostsv6 generativelanguage.googleapis.com': { code: 0, stdout: GETENT_MAPPED, stderr: '' } }, 'no IPv6 address for generativelanguage.googleapis.com (getent ahostsv6)'],
        ['no answer', { 'getent ahostsv6 generativelanguage.googleapis.com': { code: 2, stdout: '', stderr: '' } }, 'no IPv6 address for generativelanguage.googleapis.com (getent ahostsv6)'],
        ['no route', { 'ip -6 route show default': { code: 0, stdout: '', stderr: '' } }, 'no IPv6 default route (ip -6 route show default prints nothing)'],
        ['no ip', { 'ip -6 route show default': { code: 127, stdout: '', stderr: 'ip: not found' } }, 'ip -6 route show default failed (ip: not found)'],
      ] as const) {
        const { r } = await run({ commands });
        expect(find(r, 'ai-ipv6'), name).toMatchObject({ status: 'fail', detail: expect.stringContaining(detail), fix: FIX });
      }
      const v4 = await run({ loadConfig: async () => ({ ...aiCfg, ai: { ...AI_ON, upstreamIp: 'ipv4' } }) as CloudConfig });
      expect(find(v4.r, 'ai-ipv6')).toMatchObject({ status: 'skip', detail: 'upstream_ip: ipv4' });
      expect(v4.runner.lines().filter((l) => /getent|ip -6/.test(l))).toEqual([]);
      // what it runs: the lookup and the routing table, nothing that connects
      const ok = await run();
      expect(ok.runner.lines().filter((l) => /getent|ip -6|curl|wget|nc |ping/.test(l))).toEqual(['getent ahostsv6 generativelanguage.googleapis.com', 'ip -6 route show default']);
    });

    it('ai-usage: the state folder halugraph-ai 0700, no usage file of a newer schema, nothing damaged today', async () => {
      for (const [name, o, status, detail] of [
        ['mode', { files: { [STATE]: dirInfo(0o755, AI_UID, G_AI) } }, 'warn', `${STATE}: uid ${AI_UID}, mode 0755 (halugraph-ai 0700 expected)`],
        ['owner', { files: { [STATE]: dirInfo(0o700) } }, 'warn', `${STATE}: uid 0, mode 0700 (halugraph-ai 0700 expected)`],
        ['newer schema', { usage: { [`${STATE}/usage-2026-10-01.json`]: { ok: true, text: usageFile(2, '2026-10-01') } } }, 'warn', 'usage-2026-10-01.json has schema 2, newer than this release\'s 1'],
        ['damaged today', { listing: ['usage-2026-10-01.json', 'usage-2026-10-01.damaged-1.json'] }, 'warn', 'the usage file of 2026-10-01 was damaged (usage-2026-10-01.damaged-1.json): halugraph AI is closed for everyone until 00:00 UTC'],
        ['not JSON', { usage: { [`${STATE}/usage-2026-09-30.json`]: { ok: true, text: '{"schema":1,' } } }, 'warn', 'usage-2026-09-30.json is not valid JSON'],
        ['a link', { usage: { [`${STATE}/usage-2026-09-30.json`]: { ok: false, problem: 'link' } } }, 'warn', 'usage-2026-09-30.json is a symbolic link (not followed)'],
      ] as const) {
        const f = find((await run(o as AiOver)).r, 'ai-usage');
        expect(f, name).toMatchObject({ status, detail: expect.stringContaining(detail) });
        expect(f.fix, name).toBeTruthy();
      }
      expect(find((await run({ listing: ['usage-2026-10-01.json', 'usage-2026-10-01.damaged-1.json'] })).r, 'ai-usage').fix).toContain('"A damaged usage file"');
      // yesterday's damage is history: not a warning
      expect(find((await run({ listing: ['usage-2026-10-01.json', 'usage-2026-09-30.damaged-1.json'] })).r, 'ai-usage').status).toBe('pass');
      expect(find((await run({ files: { [STATE]: null } })).r, 'ai-usage')).toMatchObject({ status: 'skip', detail: `${STATE} is not made yet: systemd makes it at halugraph-ai.service's first start` });
      const linked = await run({ files: { [STATE]: linkInfo } });
      expect(find(linked.r, 'ai-usage')).toMatchObject({ status: 'warn', detail: `${STATE} is not a directory (not followed)` });
      expect(linked.seen.filter((s) => s.path.startsWith(`${STATE}/`) || (s.path === STATE && s.fn !== 'lstat'))).toEqual([]);
    });

    it('no network: with ai: on doctor fetches nothing it did not fetch before, never Google, and opens no https connection', async () => {
      const fetched = (urls: string[]) => (async (url: string | URL) => {
        urls.push(String(url));
        return deps().fetch(url);
      }) as typeof fetch;
      const off: string[] = [];
      const on: string[] = [];
      await doctor(aiDeps({ loadConfig: async () => ({ ...aiCfg, ai: null }) as CloudConfig, fetch: fetched(off) }).deps, { configPath: '/x', probe: false });
      const request = vi.spyOn(https, 'request');
      const get = vi.spyOn(https, 'get');
      const connect = vi.spyOn(tls, 'connect');
      try {
        await doctor(aiDeps({ fetch: fetched(on) }).deps, { configPath: '/x', probe: false });
        expect(request).not.toHaveBeenCalled();
        expect(get).not.toHaveBeenCalled();
        expect(connect).not.toHaveBeenCalled();
      } finally {
        request.mockRestore();
        get.mockRestore();
        connect.mockRestore();
      }
      const random = (u: string) => u.replace(/^https:\/\/[a-z2-7]{16}\./, 'https://<random>.');
      expect(on.map(random).sort()).toEqual(off.map(random).sort());
      expect(on.filter((u) => /googleapis|google\.com|gemini/i.test(u))).toEqual([]);
    });
  });

  it.skipIf(process.platform !== 'linux')('aiControlLine: one request line per connection on a unix socket; a timeout, a closed socket, a missing socket and an endless answer are errors (unix sockets: Linux)', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-ai-control ü-'));
    const sock = path.join(tmp, 'control.sock');
    const got: string[] = [];
    let mode: 'answer' | 'silent' | 'close' | 'endless' | 'nonl' = 'answer';
    const server = net.createServer((c) => {
      let buf = '';
      c.setEncoding('utf8');
      c.on('data', (d: string) => {
        buf += d;
        if (!buf.includes('\n')) return;
        got.push(buf);
        if (mode === 'answer') c.end('{"ok":true,"x":1}\n{"ignored":true}\n');
        else if (mode === 'close') c.end();
        else if (mode === 'nonl') c.end('{"ok":true}');
        else if (mode === 'endless') {
          const chunk = 'x'.repeat(1024 * 1024);
          const write = () => {
            while (c.writable && c.write(chunk));
            if (c.writable) c.once('drain', write);
          };
          write();
        }
      });
      c.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => server.listen(sock, resolve));
    try {
      expect(await aiControlLine(sock, '{"verb":"hello"}')).toBe('{"ok":true,"x":1}');
      expect(got).toEqual(['{"verb":"hello"}\n']);
      mode = 'nonl';
      expect(await aiControlLine(sock, '{"verb":"hello"}')).toBe('{"ok":true}');
      mode = 'silent';
      await expect(aiControlLine(sock, '{"verb":"hello"}', 150)).rejects.toThrow(/no answer within 150 ms/);
      mode = 'close';
      await expect(aiControlLine(sock, '{"verb":"hello"}')).rejects.toThrow(/closed without an answer/);
      mode = 'endless';
      await expect(aiControlLine(sock, '{"verb":"hello"}', 10_000)).rejects.toThrow(/answer is longer than/);
      await expect(aiControlLine(path.join(tmp, 'missing.sock'), '{"verb":"hello"}')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});
