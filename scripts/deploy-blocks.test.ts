/**
 * deploy/ornio (spec §13.9): the files the operator installs on the host.
 *
 * - The blocks quoted in the spec (cloud.yaml and the Apache vhost of §13.9, the ACL example of §13.3) equal the
 *   files byte for byte; the preview vhost is the main one with only its names and certificate changed.
 * - The shipped cloud.yaml is accepted by the gateway's own parser once the operator filled in the App's client id.
 * - The systemd units carry the values of §13.4 / §13.9 (and wsd none of the mount-namespace options).
 * - libuv's thread pool (§13.3 Password sign-in): the gateway unit sets UV_THREADPOOL_SIZE=8, and bin/halugraph-cloud.js
 *   asks for 8 before anything uses the pool (unless the environment says otherwise) — checked through the process's
 *   own `libuv-worker` threads in /proc on Linux.
 * - The runbook's password path says what a password reset and a `users revoke` do.
 * - The runbook marks every root block "Needs the host owner's approval." and keeps the preflight read-only.
 * - auth: password (the demo setup without GitHub, spec §13.3 "Password sign-in"): the drop-ins of
 *   deploy/ornio/auth-password/ reset each unit's LoadCredential= so no GitHub credential is loaded (a missing one
 *   fails a unit); the demo cloud.yaml the runbook describes parses; the runbook's users block runs as written against
 *   the real `acl passwd` / `acl check`. Opt-in `HALUGRAPH_TEST_SYSTEMD_USER=1`: the drop-ins under a real systemd
 *   (probe units in the user manager: without the drop-in 243/CREDENTIALS, with it the session key only).
 * - release.sh runs against stubs of docker / systemctl / curl in a temp folder (Linux only), and against a fake
 *   wsd on its admin socket for the volume-maintenance gate (it asks with the real node, as on the host). Each run is
 *   its own process group, ended whole if it hangs. HALUGRAPH_TEST_RELEASE_SHELL=/bin/bash runs them under bash.
 * - *(spec §13.14)* release.sh step 4b, the editor screenshot: the stub docker plays og-shot.mjs (a good PNG, a wrong
 *   size, oversize, text, nothing, a flood on either stream, a hang) and the release's flags, order, single read-only
 *   mount, host time limit, capture caps, acceptance, fallback (to the previous release's picture, named by the
 *   release that took it, through a chain), failures inside the step (chown, cp) and `--og <name>` are checked on the
 *   files it leaves; a static test finds any command in the step's functions that could stop a release. The runbook's
 *   step 7 quotes the step's output lines as release.sh prints them.
 * - *(spec §13.4 Network speed)* the network caps in the docs: the shipped caps (100 down / 20 up), the modules lines
 *   (exactly `NET_MODULES`), `nsenter` and the source-routing sysctl in the preflight, no name of the IFB method left
 *   (`hlgup` only next to `cloud.mjs`, the rollback's check), the uplink read by hand through `nsenter`, the rollback
 *   passages, the runbook's "The uplink cap" rollout and its undo in order, and the wsd unit that lets wsd enter a
 *   container's network namespace. `release.sh --rollback` refuses a release that caps the uplink through an IFB (its
 *   bundle names `hlgup`) while `net_up_mbit` is set in cloud.yaml's `limits` or the ACL (stubs, Linux only).
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { AI_LOCAL_SOCKET } from '../src/cloud/ai/local';
import { parseAcl } from '../src/cloud/auth/acl';
import { AI_REFUSAL_CODES } from '../src/shared/halugraphAi';
import { runAclCli, type CliIo } from '../src/cloud/auth/cli';
import { verifyPasswordSync } from '../src/cloud/auth/passwords';
import { parseCloudConfig } from '../src/cloud/config';
import { aiConfigFinding } from '../src/cloud/doctor';
import { meModels } from '../src/cloud/gateway/aiClient';
import { AI_DIR_MODE, type WsdCore } from '../src/cloud/wsd/core';
import { startWsd, type RunningWsd } from '../src/cloud/wsd/server';
import { NET_MODULES } from '../src/cloud/wsd/shaping';
import { removeTree, spawnNodeWatched } from '../src/server/testSpawn';
import { makeRng } from '../src/shared/testHelpers';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEPLOY = path.join(REPO, 'deploy', 'ornio');
const SPEC = fs.readFileSync(path.join(REPO, 'docs', 'spec.md'), 'utf8');
const read = (...p: string[]) => fs.readFileSync(path.join(DEPLOY, ...p), 'utf8');
const LINUX_ONLY = process.platform === 'win32';

/** The text of a spec section `### <num> …` up to the next heading of the same or a higher level. */
function specSection(num: string): string {
  const start = SPEC.indexOf(`\n### ${num} `);
  if (start < 0) throw new Error(`spec section ${num} not found`);
  const rest = SPEC.slice(start + 1);
  const end = rest.slice(4).search(/\n#{2,3} /);
  return end < 0 ? rest : rest.slice(0, end + 4);
}

/** The fenced code blocks of `lang` in `text`, de-indented by their fence's indentation. */
function codeBlocks(text: string, lang: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`^( *)\`\`\`${lang}\\n([\\s\\S]*?)^\\1\`\`\``, 'gm');
  for (const m of text.matchAll(re)) {
    const indent = m[1];
    out.push(
      m[2]
        .split('\n')
        .map((l) => (l.startsWith(indent) ? l.slice(indent.length) : l))
        .join('\n'),
    );
  }
  return out;
}

/** Cloudflare's published ranges (https://www.cloudflare.com/ips-v4, ips-v6): every ranges vhost lists exactly these. */
const CF_RANGES = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18',
  '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32',
];
/** The `Require ip` lines of a vhost, and the ranges they list. */
const requireLines = (text: string) => text.split('\n').filter((l) => /^\s*Require ip /.test(l));
const rangesOf = (text: string) => requireLines(text).flatMap((l) => l.trim().split(/\s+/).slice(2));
/** A vhost file without its leading comment lines. */
const withoutLeadingComments = (text: string) => text.replace(/^(?:#[^\n]*\n)+/, '');

describe('deploy/ornio equals the blocks of the spec (§13.9, §13.3)', () => {
  it('cloud.yaml is the §13.9 block', () => {
    const blocks = codeBlocks(specSection('13.9'), 'yaml');
    expect(blocks.length).toBeGreaterThanOrEqual(1);
    expect(read('cloud.yaml')).toBe(blocks[0]);
  });

  it('apache/halugraph.conf is the §13.9 block', () => {
    const blocks = codeBlocks(specSection('13.9'), 'apache');
    expect(blocks).toHaveLength(1);
    expect(read('apache', 'halugraph.conf')).toBe(blocks[0]);
  });

  it('apache/halugraph-cf-ranges.conf is the §13.9 block with the Cloudflare-ranges origin check and the preview alias', () => {
    const spec = read('apache', 'halugraph.conf').split('\n');
    const variant = read('apache', 'halugraph-cf-ranges.conf').split('\n');
    // every line of the spec's vhost is there, except Authenticated Origin Pulls and the ServerAlias, which grows
    const aop = /SSLVerifyClient|SSLVerifyDepth|SSLCACertificateFile/;
    for (const line of spec.filter((l) => !aop.test(l) && !/ServerAlias/.test(l))) expect(variant, line).toContain(line);
    expect(variant.join('\n')).not.toMatch(aop);
    expect(variant).toContain('  ServerAlias www.halugraph.com *.halugraph.com');
    // only Cloudflare's published ranges (https://www.cloudflare.com/ips-v4, ips-v6), inside one <Location />
    expect(rangesOf(variant.join('\n'))).toEqual(CF_RANGES);
    const text = variant.join('\n');
    expect(text).toMatch(/<Location \/>\n(\s*Require ip [^\n]+\n)+\s*<\/Location>/);
    expect(text).not.toMatch(/Require (all granted|valid-user)/);
  });

  it('apache/halugraph-publish.conf is the first §13.13 block, halugraph-publish-cf-ranges.conf the second after its comment header', () => {
    const blocks = codeBlocks(specSection('13.13'), 'apache');
    expect(blocks).toHaveLength(2);
    expect(read('apache', 'halugraph-publish.conf')).toBe(blocks[0]);
    const ranges = read('apache', 'halugraph-publish-cf-ranges.conf');
    // a comment header like halugraph-cf-ranges.conf's (what it is, where it is installed, the ranges' source)
    expect(ranges).toMatch(/^# \/etc\/apache2\/sites-available\/halugraph-publish\.conf — /);
    expect(ranges.split('\n').slice(0, 8).join('\n')).toMatch(/https:\/\/www\.cloudflare\.com\/ips-v4/);
    expect(withoutLeadingComments(ranges)).toBe(blocks[1]);
  });

  it('every ranges vhost lists exactly Cloudflare\'s ranges, in the same lines (one list to update when they change)', () => {
    const main = read('apache', 'halugraph-cf-ranges.conf');
    const publish = read('apache', 'halugraph-publish-cf-ranges.conf');
    expect(rangesOf(main)).toEqual(CF_RANGES);
    expect(rangesOf(publish)).toEqual(CF_RANGES);
    expect(requireLines(publish)).toEqual(requireLines(main));
    expect(publish).toMatch(/<Location \/>\n(\s*Require ip [^\n]+\n)+\s*<\/Location>/);
    expect(publish).not.toMatch(/Require (all granted|valid-user)/);
  });

  it('the publish vhosts serve the shipped publish_domain and its one wildcard level, with its own certificate', () => {
    const text = read('cloud.yaml').replace('Iv23…', 'Iv23liAbCdEf0123456789');
    const domain = parseCloudConfig(text, { version: '0.1.0' }).publish?.domain;
    expect(domain).toBe('halugraph.cc');
    for (const name of ['halugraph-publish.conf', 'halugraph-publish-cf-ranges.conf']) {
      const conf = read('apache', name);
      expect(conf, name).toContain(`  ServerName ${domain}\n`);
      expect(conf, name).toContain(`  ServerAlias *.${domain}\n`); // www. too: one wildcard level
      expect(conf, name).toContain(`  SSLCertificateFile    /etc/halugraph/tls/origin-${domain}.pem\n`);
      expect(conf, name).toContain(`  SSLCertificateKeyFile /etc/halugraph/tls/origin-${domain}.key\n`);
    }
  });

  it('the publish vhosts are halugraph.conf with the publish differences of §13.13: no cookies either way, small bodies, no WebSocket, their own logs', () => {
    const main = read('apache', 'halugraph.conf').split('\n');
    const pub = read('apache', 'halugraph-publish.conf');
    const lines = pub.split('\n');
    // every line of the main vhost is there, except its names, certificate, body limit, ProxyPass (no upgrade) and logs
    const differs = /ServerName|ServerAlias|SSLCertificate(Key)?File|LimitRequestBody|ProxyPass|CustomLog|ErrorLog/;
    for (const line of main.filter((l) => !differs.test(l))) expect(lines, line).toContain(line);
    for (const line of [
      '  RequestHeader unset Cookie early',
      '  RequestHeader unset Authorization early',
      '  Header unset Set-Cookie',
      '  Header always unset Set-Cookie',
      '  LimitRequestBody 65536',
      '  ProxyPass / "unix:/run/halugraph/gateway.sock|http://halugraph.invalid/" timeout=600',
      '  CustomLog ${APACHE_LOG_DIR}/halugraph-publish-access.log halugraph',
      '  ErrorLog  ${APACHE_LOG_DIR}/halugraph-publish-error.log',
      '  SSLVerifyClient require                                    # Authenticated Origin Pulls',
    ]) {
      expect(lines, line).toContain(line);
    }
    expect(pub).not.toMatch(/upgrade=websocket/);
    // the ranges variant: the same lines without Authenticated Origin Pulls, with the <Location /> check
    const ranges = withoutLeadingComments(read('apache', 'halugraph-publish-cf-ranges.conf'));
    const aop = /SSLVerifyClient|SSLVerifyDepth|SSLCACertificateFile/;
    for (const line of lines.filter((l) => !aop.test(l))) expect(ranges.split('\n'), line).toContain(line);
    expect(ranges).not.toMatch(aop);
  });

  it('acl.yaml is the §13.3 example, acl-password.yaml the password sign-in one', () => {
    const blocks = codeBlocks(specSection('13.3'), 'yaml');
    expect(blocks).toHaveLength(2);
    expect(read('acl.yaml')).toBe(blocks[0]);
    expect(read('acl-password.yaml')).toBe(blocks[1]);
  });

  it('the preview vhost is the main one with preview names and its own certificate (and nothing else)', () => {
    const main = read('apache', 'halugraph.conf');
    const expected = main
      .replace('  ServerName halugraph.com\n', '  ServerName preview.halugraph-preview.com\n')
      .replace('  ServerAlias www.halugraph.com\n', '  ServerAlias *.halugraph-preview.com\n')
      .replace('origin-halugraph.com.pem', 'origin-halugraph-preview.com.pem')
      .replace('origin-halugraph.com.key', 'origin-halugraph-preview.com.key');
    expect(expected).not.toBe(main);
    expect(read('apache', 'halugraph-preview.conf')).toBe(expected);
  });

  it('the Apache vhost keeps the security lines of §13.9 (Authenticated Origin Pulls, the client IP header)', () => {
    const conf = read('apache', 'halugraph.conf');
    for (const line of [
      'SSLVerifyClient require',
      'RequestHeader unset X-Halugraph-Client-IP early',
      'RequestHeader set   X-Halugraph-Client-IP "expr=%{req:CF-Connecting-IP}"',
      'ProxyAddHeaders Off',
      'ProxyPass / "unix:/run/halugraph/gateway.sock|http://halugraph.invalid/" upgrade=websocket timeout=600',
    ]) {
      expect(conf).toContain(line);
    }
    expect(conf).toContain('\\"%m %U\\"'); // %U: no query strings (the callback's code) in the log
  });
});

const HALUWORLD = {
  id: 'haluworld',
  title: 'haluworld',
  description: 'The halugraph showcase: four audiovisual worlds with an attract mode.',
  repo: 'https://github.com/halugraph/haluworld.git',
};

describe('the shipped cloud.yaml against the gateway parser (src/cloud/config.ts)', () => {
  it('is refused as shipped (the App placeholders must be filled in) and accepted once they are; it offers haluworld', () => {
    const text = read('cloud.yaml');
    expect(() => parseCloudConfig(text, { version: '0.1.0' })).toThrow(/client_id/);
    const withApp = text.replace('Iv23…', 'Iv23liAbCdEf0123456789');
    const cfg = parseCloudConfig(withApp, { version: '0.1.0' });
    // halugraph's public showcase repository (spec §13.8 New project from a template)
    expect(cfg.projectTemplates).toEqual([HALUWORLD]);
    // a repository that still holds a placeholder is refused
    const placeholder = withApp.replace(HALUWORLD.repo, 'https://github.com/<owner>/haluworld.git');
    expect(() => parseCloudConfig(placeholder, { version: '0.1.0' })).toThrow(/project_templates\[0\]\.repo.*\(haluworld\) still holds a placeholder/);
    // …or the entry deleted: no templates, only the Empty project
    const withoutTemplates = withApp.replace(/^project_templates:[^\n]*\n(?:[ ]+[^\n]*\n)*/m, '');
    expect(withoutTemplates).not.toContain('haluworld');
    expect(parseCloudConfig(withoutTemplates, { version: '0.1.0' }).projectTemplates).toEqual([]);
    expect(cfg.publicUrl).toBe('https://halugraph.com');
    expect(cfg.previewDomain).toBe('halugraph-preview.com');
    expect(cfg.listen).toEqual({ kind: 'systemd' });
    expect(cfg.backend).toBe('docker');
    expect(cfg.insecureDev).toBe(false);
    expect(cfg.dataDir).toBe('/var/lib/halugraph');
    expect(cfg.aclPath).toBe('/etc/halugraph/acl.yaml');
    expect(cfg.docker.slice).toBe('halugraph-ws.slice'); // the slice unit below
    expect(cfg.limits.maxAttachmentMb).toBeLessThanOrEqual(95);
  });

  it("blocks the owner's other hosts by name and caps each workspace's network (spec §13.4: ornio's line is 1000 / 500 Mbit/s)", () => {
    const text = read('cloud.yaml').replace('Iv23…', 'Iv23liAbCdEf0123456789');
    const cfg = parseCloudConfig(text, { version: '0.1.0' });
    expect(cfg.firewall.extraBlockedHosts).toEqual(['fg.nilware.io', 'tkd.nilware.io']);
    // the owner's caps: 100 down / 20 up (the uplink on the container's own eth0 needs no IFB, which ornio's kernel lacks)
    expect(cfg.limits).toMatchObject({ netDownMbit: 100, netUpMbit: 20 });
    expect(cfg.limitsMax).toMatchObject({ netDownMbit: 1000, netUpMbit: 500 });
    // the comments say what the keys mean (Mbit/s, unset = no cap), and nothing of the IFB method is left
    expect(text).toMatch(/extra_blocked_hosts[^\n]*\n[^\n]*#[^\n]*IPv4/);
    expect(text).toMatch(/net_\*_mbit: Mbit\/s per workspace/);
    expect(text).not.toMatch(new RegExp(`IFB|${['hlg', 'up'].join('')}`));
  });

  it('publishes on halugraph.cc (spec §13.13) with the access the file says — ornio\'s is the host owner\'s decision, never pinned here', () => {
    const text = read('cloud.yaml').replace('Iv23…', 'Iv23liAbCdEf0123456789');
    const cfg = parseCloudConfig(text, { version: '0.1.0' });
    const written = /^publishing:\s*\{\s*access:\s*(\w+)/m.exec(text)?.[1];
    expect(written, 'the shipped file names its publishing access').toBeDefined();
    expect(cfg.publish).toEqual({ domain: 'halugraph.cc', access: written, maxSites: 10, maxSiteBytes: 100 * 1024 * 1024, maxSiteFiles: 5000 });
    // the comment beside it names the decision and the Public Suffix List caveat
    expect(text).toMatch(/publishing:[^\n]*# ornio: the host owner's decision/);
    expect(text).toMatch(/Public Suffix List/);
    // without the publish_domain line publishing is off (the publishing: mapping alone is ignored)
    expect(parseCloudConfig(text.replace(/^publish_domain:[^\n]*\n/m, ''), { version: '0.1.0' }).publish).toBeNull();
  });

  it('the ornio demo edit (previews on halugraph.com, preview_same_site: true, the ranges vhosts) parses with publishing on', () => {
    const demo = read('cloud.yaml')
      .replace('Iv23…', 'Iv23liAbCdEf0123456789')
      .replace(/^preview_domain: halugraph-preview\.com/m, 'preview_domain: halugraph.com')
      .replace(/^preview_same_site: false/m, 'preview_same_site: true');
    expect(demo).not.toBe(read('cloud.yaml'));
    const cfg = parseCloudConfig(demo, { version: '0.1.0' });
    expect(cfg).toMatchObject({ previewDomain: 'halugraph.com', previewSameSite: true, publish: { domain: 'halugraph.cc' } });
  });

  it('the runbook names the shipped haluworld template, how to drop it, and the placeholder refusal', () => {
    const runbook = read('README.md').replace(/\s+/g, ' ');
    expect(runbook).toContain(HALUWORLD.repo);
    expect(runbook).toContain('still holds a placeholder');
    expect(runbook).not.toContain('<owner>');
    expect(demoText().replace(/\s+/g, ' ')).toContain('delete the `github:` block (its two lines — nothing else is left to fill in)');
  });
});

/** A systemd unit as `section → key → values` (repeated keys keep every value). */
function parseUnit(text: string): Record<string, Record<string, string[]>> {
  const out: Record<string, Record<string, string[]>> = {};
  let section = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    const s = /^\[(.+)\]$/.exec(line);
    if (s) {
      section = s[1];
      out[section] ??= {};
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) throw new Error(`not a unit line: ${line}`);
    const key = line.slice(0, eq).trim();
    (out[section][key] ??= []).push(line.slice(eq + 1).trim());
  }
  return out;
}
const unit = (name: string) => parseUnit(read('systemd', name));

/** A systemd time span (`15`, `6h`, `30min`, `1h 30min`) in seconds; `infinity` and anything else throws. */
function systemdSeconds(text: string): number {
  const units: Record<string, number> = { '': 1, s: 1, sec: 1, m: 60, min: 60, h: 3600, hr: 3600, d: 86400 };
  let total = 0;
  const parts = text.trim().split(/\s+/);
  for (const p of parts) {
    const m = /^(\d+)([a-z]*)$/.exec(p);
    if (!m || units[m[2]] === undefined) throw new Error(`not a time span: ${text}`);
    total += Number(m[1]) * units[m[2]];
  }
  return total;
}
const one = (u: Record<string, Record<string, string[]>>, section: string, key: string) => {
  const v = u[section]?.[key];
  expect(v, `${section}.${key}`).toBeDefined();
  expect(v, `${section}.${key}`).toHaveLength(1);
  return v![0];
};

describe('systemd units (spec §13.4, §13.9)', () => {
  it('the units are exactly the six of the spec (halugraph-ai.service: installed only when the owner turns halugraph AI on, §13.17)', () => {
    expect(fs.readdirSync(path.join(DEPLOY, 'systemd')).sort()).toEqual([
      'halugraph-ai.service',
      'halugraph-gateway.service',
      'halugraph-gateway.socket',
      'halugraph-workspaces.service',
      'halugraph-ws.slice',
      'halugraph-wsd.service',
    ]);
  });

  it('halugraph-gateway.socket: /run/halugraph/gateway.sock, halugraph:www-data 0660', () => {
    const u = unit('halugraph-gateway.socket');
    expect(one(u, 'Socket', 'ListenStream')).toBe('/run/halugraph/gateway.sock');
    expect(one(u, 'Socket', 'SocketUser')).toBe('halugraph');
    expect(one(u, 'Socket', 'SocketGroup')).toBe('www-data');
    expect(one(u, 'Socket', 'SocketMode')).toBe('0660');
  });

  it('halugraph-gateway.service: user halugraph, the hardening of §13.9, its two credentials only', () => {
    const u = unit('halugraph-gateway.service');
    const expected: Record<string, string> = {
      User: 'halugraph',
      NoNewPrivileges: 'yes',
      ProtectSystem: 'strict',
      ProtectHome: 'yes',
      PrivateTmp: 'yes',
      PrivateDevices: 'yes',
      ReadWritePaths: '/var/lib/halugraph',
      CapabilityBoundingSet: '',
      RestrictAddressFamilies: 'AF_UNIX AF_INET AF_INET6',
      SystemCallFilter: '@system-service',
      UMask: '0077',
      MemoryMax: '2G',
      TasksMax: '512',
    };
    for (const [k, v] of Object.entries(expected)) expect(one(u, 'Service', k), k).toBe(v);
    expect(u.Service.LoadCredential.map((c) => c.split(':')[0]).sort()).toEqual(['github-client-secret', 'session-key']);
    for (const c of u.Service.LoadCredential) expect(c).toMatch(/^[a-z-]+:\/etc\/halugraph\/credentials\/[a-z-]+$/);
    // secrets never in the environment: its only variable is libuv's thread pool (see "libuv's thread pool" below)
    expect(u.Service.Environment).toEqual(['UV_THREADPOOL_SIZE=8']);
    expect(u.Service.SupplementaryGroups ?? []).not.toContain('docker');
    expect(one(u, 'Unit', 'Requires')).toBe('halugraph-gateway.socket');
    expect(one(u, 'Service', 'ExecStart')).toBe('/usr/bin/node /opt/halugraph/current/bin/halugraph-cloud.js gateway --config /etc/halugraph/cloud.yaml');
    expect(Number(one(u, 'Service', 'TimeoutStopSec'))).toBeLessThanOrEqual(10);
  });

  it("wsd counts as started only once its socket exists, so the gateway (After=halugraph-wsd.service) finds it", () => {
    const u = unit('halugraph-wsd.service');
    const post = u.Service.ExecStartPost;
    expect(post, 'ExecStartPost').toBeDefined();
    const line = Array.isArray(post) ? post.join('\n') : String(post);
    expect(line).toContain('/run/halugraph-wsd/wsd.sock');
    expect(line).toMatch(/\[ -S /);
    expect(line).toMatch(/\$\$/); // systemd's escape for $: a bare $ would be expanded by systemd itself
    expect(one(unit('halugraph-gateway.service'), 'Unit', 'After').split(/\s+/)).toContain('halugraph-wsd.service');
  });

  it('halugraph-wsd.service: root after docker, the App key, and no option that would hide its mounts from dockerd', () => {
    const u = unit('halugraph-wsd.service');
    expect(one(u, 'Service', 'User')).toBe('root');
    expect(one(u, 'Unit', 'After').split(/\s+/)).toContain('docker.service');
    expect(one(u, 'Unit', 'Requires')).toBe('docker.service');
    expect(one(u, 'Service', 'NoNewPrivileges')).toBe('yes');
    expect(one(u, 'Service', 'UMask')).toBe('0077');
    expect(u.Service.LoadCredential).toEqual(['github-app-key:/etc/halugraph/credentials/github-app-key']);
    expect(one(u, 'Service', 'ExecStart')).toBe('/usr/bin/node /opt/halugraph/current/bin/halugraph-cloud.js wsd --config /etc/halugraph/cloud.yaml');
    const mountNamespace = [
      'ProtectSystem',
      'ProtectHome',
      'PrivateTmp',
      'PrivateDevices',
      'PrivateMounts',
      'PrivateNetwork',
      'ReadWritePaths',
      'ReadOnlyPaths',
      'InaccessiblePaths',
      'TemporaryFileSystem',
      'BindPaths',
      'BindReadOnlyPaths',
      'MountFlags',
      'ProtectKernelTunables',
      'ProtectKernelModules',
      'ProtectKernelLogs',
      'ProtectControlGroups',
      'ProtectProc',
      'ProcSubset',
      'ProtectHostname',
      'ProtectClock',
      'RuntimeDirectory',
      'StateDirectory',
    ];
    for (const k of mountNamespace) expect(u.Service[k], k).toBeUndefined();
    // (spec §13.4 Network speed) the uplink cap: wsd runs `nsenter --net=<Docker's SandboxKey> tc …`, whose setns into a
    // workspace container's network namespace needs CAP_SYS_ADMIN and no namespace restriction, and tc / ip talk
    // netlink — so none of these may ever be added (the unit itself stays as it is: release.sh flags a changed unit)
    for (const k of ['RestrictNamespaces', 'CapabilityBoundingSet', 'AmbientCapabilities', 'SystemCallFilter', 'PrivateUsers']) expect(u.Service[k], k).toBeUndefined();
    expect(one(u, 'Service', 'RestrictAddressFamilies').split(/\s+/)).toContain('AF_NETLINK');
    expect(u.Socket).toBeUndefined(); // no network listener of any kind
    // the unit names both sockets wsd makes (the host-only verbs on admin.sock, root 0600)
    expect(read('systemd', 'halugraph-wsd.service')).toMatch(/admin\.sock \(root:root 0600/);
    // a stop (release.sh, a host shutdown) sends SIGTERM to wsd only, which waits for a running repair / shrink —
    // resize2fs cut short corrupts the volume — within a long, finite bound (never infinity: a host must shut down)
    expect(one(u, 'Service', 'KillMode')).toBe('mixed');
    const stop = one(u, 'Service', 'TimeoutStopSec');
    expect(stop).not.toMatch(/infinity/i);
    expect(systemdSeconds(stop)).toBeGreaterThanOrEqual(3 * 3600);
    expect(systemdSeconds(stop)).toBeLessThanOrEqual(12 * 3600);
    expect(read('systemd', 'halugraph-wsd.service')).toMatch(/operator's call/);
    // a reboot / poweroff is no unit stop: systemd's shutdown targets force it after 30 min, whatever TimeoutStopSec says
    const comment = read('systemd', 'halugraph-wsd.service').split('\n').filter((l) => l.startsWith('#')).join(' ');
    expect(comment).toMatch(/JobTimeoutSec=30min/);
    expect(comment).toMatch(/do not reboot/i);
    expect(comment).not.toMatch(/shutdown during a long repair therefore waits up to 6 h/);
  });

  it("(halugraph AI) the wsd unit's comment states the modes wsd sets now: its folder 0751, ws/ 0711, each ws/<n>/ai/ halugraph-ai:<the workspace's gid> 0710 — never the 0750 of before", () => {
    const comment = read('systemd', 'halugraph-wsd.service')
      .split('\n')
      .filter((l) => l.startsWith('#'))
      .map((l) => l.replace(/^#\s?/, ''))
      .join(' ');
    // the same modes as the tmpfiles snippet (wsd's own, set again at each start) and core.ts's AI_DIR_MODE
    const [top, ws] = tmpfilesLines(read('tmpfiles', 'halugraph.conf'));
    expect(comment).toContain(`/run/halugraph-wsd/ (directory ${top[2]} root:halugraph)`);
    expect(comment).toContain(`ws/ ${ws[2]} root:root`);
    expect(comment).toContain(`ws/<n>/ai/ (halugraph-ai:<the workspace's gid> 0${AI_DIR_MODE.toString(8)})`);
    expect(comment).not.toMatch(/0750/);
  });

  it('reads systemd time spans', () => {
    expect([systemdSeconds('15'), systemdSeconds('6h'), systemdSeconds('30min'), systemdSeconds('1h 30min'), systemdSeconds('90s')]).toEqual([15, 21600, 1800, 5400, 90]);
    expect(() => systemdSeconds('infinity')).toThrow();
  });

  it('halugraph-workspaces.service: oneshot after docker and wsd, stops every workspace at shutdown', () => {
    const u = unit('halugraph-workspaces.service');
    expect(one(u, 'Service', 'Type')).toBe('oneshot');
    expect(one(u, 'Service', 'RemainAfterExit')).toBe('yes');
    expect(one(u, 'Unit', 'After').split(/\s+/)).toEqual(expect.arrayContaining(['docker.service', 'halugraph-wsd.service']));
    expect(one(u, 'Service', 'ExecStop')).toMatch(/\/opt\/halugraph\/current\/bin\/halugraph-cloud\.js workspaces stop-all --timeout 30 --config \/etc\/halugraph\/cloud\.yaml$/);
    expect(Number(one(u, 'Service', 'TimeoutStopSec'))).toBeGreaterThan(30);
  });

  it('halugraph-ws.slice: the limits of §13.4', () => {
    const u = unit('halugraph-ws.slice');
    expect(u.Slice).toEqual({ MemoryMax: ['22G'], MemoryHigh: ['20G'], CPUQuota: ['1000%'], TasksMax: ['16384'], IOWeight: ['50'] });
    // the same numbers the spec quotes
    for (const v of ['MemoryMax=22G', 'MemoryHigh=20G', 'CPUQuota=1000%', 'TasksMax=16384', 'IOWeight=50']) expect(specSection('13.4')).toContain(v);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// (halugraph AI, spec §13.17) the broker's unit, the tmpfiles snippet, the gateway unit left alone, cloud.yaml's ai:
// ---------------------------------------------------------------------------------------------------------------

/** The non-comment lines of a tmpfiles.d file, split into their fields. */
const tmpfilesLines = (text: string) =>
  text
    .split('\n')
    .filter((l) => l.trim() !== '' && !l.startsWith('#'))
    .map((l) => l.trim().split(/\s+/));
/**
 * The SHA-256 of `halugraph-gateway.service` before halugraph AI: the gateway unit never changes for it — no
 * credential, no group, no path — so release.sh shows no "differs" note on every host after the release.
 */
const GATEWAY_UNIT_SHA256 = '64cfb6ea353a12214351ccebec14acb66c02c57e61fae428a19ccaa54104e3aa';
/** The `ai:` keys the shipped cloud.yaml and the spec's quoted block hold (spec §13.17 Configuration: only these six). */
const SHIPPED_AI_KEYS = ['access', 'daily_usd_per_user', 'daily_usd_total', 'models', 'upstream_ip', 'prices'];

describe('(halugraph AI, spec §13.17) the broker unit, the tmpfiles snippet and cloud.yaml', () => {
  it('halugraph-ai.service is the unit spec §13.17 quotes, byte for byte', () => {
    const blocks = codeBlocks(specSection('13.17'), 'ini');
    expect(blocks).toHaveLength(1);
    expect(read('systemd', 'halugraph-ai.service')).toBe(blocks[0]);
  });

  it('halugraph-ai.service: its own user (not in group halugraph), its two credentials, wsd\'s ws/ writable, no core dumps, its own memory cap, a 40 s drain', () => {
    const u = unit('halugraph-ai.service');
    expect(one(u, 'Service', 'User')).toBe('halugraph-ai');
    expect(one(u, 'Service', 'Group')).toBe('halugraph-ai');
    // never in group halugraph: that group reaches wsd.sock
    expect(u.Service.SupplementaryGroups).toBeUndefined();
    expect(u.Service.LoadCredential).toEqual(['gemini-api-key:/etc/halugraph/credentials/gemini-api-key', 'cloud.yaml:/etc/halugraph/cloud.yaml']);
    // no key in the environment, ever: the unit has no Environment= at all
    expect(u.Service.Environment).toBeUndefined();
    expect(u.Service.EnvironmentFile).toBeUndefined();
    // the CLI reads its cloud.yaml from the credential copy ($CREDENTIALS_DIRECTORY/cloud.yaml): no --config
    expect(one(u, 'Service', 'ExecStart')).toBe('/usr/bin/node /opt/halugraph/current/bin/halugraph-cloud.js ai-broker');
    // the workspaces' sockets live in wsd's run folder; without "-" a missing ws/ fails this unit loudly, never the gateway
    expect(one(u, 'Service', 'ReadWritePaths')).toBe('/run/halugraph-wsd/ws');
    expect(one(u, 'Service', 'LimitCORE')).toBe('0'); // the process that holds bodies and the key never dumps core
    expect(one(u, 'Service', 'MemoryMax')).toBe('1G');
    expect(one(u, 'Service', 'TimeoutStopSec')).toBe('40'); // the drain: 30 s, then the store's flush
    expect(one(u, 'Service', 'RuntimeDirectory')).toBe('halugraph-ai');
    expect(one(u, 'Service', 'RuntimeDirectoryMode')).toBe('0750');
    expect(one(u, 'Service', 'StateDirectory')).toBe('halugraph-ai');
    expect(one(u, 'Service', 'StateDirectoryMode')).toBe('0700');
    const expected: Record<string, string> = {
      Type: 'simple',
      Restart: 'on-failure',
      NoNewPrivileges: 'yes',
      ProtectSystem: 'strict',
      ProtectHome: 'yes',
      PrivateTmp: 'yes',
      PrivateDevices: 'yes',
      CapabilityBoundingSet: '',
      AmbientCapabilities: '',
      RestrictAddressFamilies: 'AF_UNIX AF_INET AF_INET6',
      SystemCallFilter: '@system-service',
      UMask: '0077',
    };
    for (const [k, v] of Object.entries(expected)) expect(one(u, 'Service', k), k).toBe(v);
    expect(one(u, 'Unit', 'After').split(/\s+/)).toEqual(expect.arrayContaining(['network-online.target', 'systemd-tmpfiles-setup.service', 'halugraph-wsd.service']));
    // it depends on nothing of the gateway's, and the gateway on nothing of it
    expect(read('systemd', 'halugraph-ai.service')).not.toMatch(/^(Requires|BindsTo|PartOf)=/m);
    // started = its control socket exists (the gateway's control calls find it)
    const post = one(u, 'Service', 'ExecStartPost');
    expect(post).toContain('[ -S /run/halugraph-ai/control.sock ]');
    expect(post).toMatch(/\$\$\(seq 100\)/);
    expect(one(u, 'Install', 'WantedBy')).toBe('multi-user.target');
  });

  it('the gateway unit is untouched by halugraph AI: no gemini, no halugraph-ai, byte for byte as before', () => {
    const text = read('systemd', 'halugraph-gateway.service');
    expect(text).not.toMatch(/gemini/i);
    expect(text).not.toContain('halugraph-ai');
    expect(createHash('sha256').update(text).digest('hex')).toBe(GATEWAY_UNIT_SHA256);
  });

  it('tmpfiles/halugraph.conf is the block spec §13.17 quotes: wsd\'s run folder 0751 root:halugraph and its ws/ 0711 root:root from boot', () => {
    const blocks = codeBlocks(specSection('13.17'), 'conf');
    expect(blocks).toHaveLength(1);
    const text = read('tmpfiles', 'halugraph.conf');
    expect(text).toBe(blocks[0]);
    expect(tmpfilesLines(text)).toEqual([
      ['d', '/run/halugraph-wsd', '0751', 'root', 'halugraph', '-'],
      ['d', '/run/halugraph-wsd/ws', '0711', 'root', 'root', '-'],
    ]);
    // the spec's files table names both modes (§13.9)
    const files = specSection('13.9').replace(/\s+/g, ' ');
    expect(files).toContain('`/etc/tmpfiles.d/halugraph.conf`');
    expect(files).toMatch(/`\/run\/halugraph-wsd`[^|]*\| root:halugraph 0751/);
  });

  it.skipIf(LINUX_ONLY)('the tmpfiles modes are the ones wsd sets at its start, also over a ws/ left 0700 (unix sockets and modes: Linux only)', async () => {
    const root = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-tmpfiles-')));
    tmpDirs.push(root);
    const lines = tmpfilesLines(read('tmpfiles', 'halugraph.conf'));
    const runDir = path.join(root, 'run', 'halugraph-wsd');
    // what an older wsd under UMask=0077 left (or nothing at all: tmpfiles makes both at boot)
    await fsp.mkdir(path.join(runDir, 'ws'), { recursive: true, mode: 0o700 });
    await fsp.chmod(runDir, 0o700);
    await fsp.chmod(path.join(runDir, 'ws'), 0o700);
    const core = { ping: async () => ({ ok: true }) } as unknown as WsdCore;
    const w = await startWsd({ socketPath: path.join(runDir, 'wsd.sock'), core, scope: 'gateway' });
    try {
      const mode = (p: string) => (fs.statSync(p).mode & 0o7777).toString(8).padStart(4, '0');
      expect(mode(runDir)).toBe(lines[0][2]);
      expect(mode(path.join(runDir, 'ws'))).toBe(lines[1][2]);
    } finally {
      await w.close();
    }
  });

  it("the shipped cloud.yaml offers two models with the owner's values: $10 per user, $25 in all, today's prices and those from 2027-01-12", () => {
    const text = read('cloud.yaml');
    const block = /^ai:[^\n]*\n((?:[ ]+[^\n]*\n)*)/m.exec(text);
    expect(block, 'an ai: block').not.toBeNull();
    // only the six keys of the example (the others keep their defaults)
    expect([...block![1].matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1])).toEqual(SHIPPED_AI_KEYS);
    const cfg = parseCloudConfig(text.replace('Iv23…', 'Iv23liAbCdEf0123456789'), { version: '0.1.0' });
    // USD per 1M tokens → pico-USD per token; a cache write costs 1.25 times the input price
    const helium = { model: 'gemini-helium', inputPico: 1_500_000, outputPico: 7_500_000, cachedInputPico: 75_000, audioInputPico: 1_500_000 };
    const carbon = { model: 'gemini-4-carbon', inputPico: 4_000_000, outputPico: 20_000_000, cachedInputPico: 200_000, audioInputPico: 4_000_000 };
    expect(cfg.ai).toEqual({
      access: 'everyone',
      dailyBudgetMicroUsd: 10_000_000,
      totalBudgetMicroUsd: 25_000_000,
      model: 'gemini-helium',
      thinking: 'medium',
      models: [
        { model: 'gemini-helium', thinking: 'medium' },
        { model: 'gemini-4-carbon', thinking: 'medium', note: 'strongest reasoning' },
      ],
      upstreamIp: 'ipv6',
      prices: expect.any(Array),
      maxOutputTokens: 32_000,
      contextTokens: 1_048_576,
      maxRequestBytes: 50 * 1024 * 1024,
      concurrencyPerUser: 4,
      concurrencyTotal: 12,
    });
    const byModel = (m: string) => cfg.ai!.prices.filter((p) => p.model === m);
    expect(cfg.ai!.prices).toHaveLength(4);
    expect(byModel('gemini-helium')).toEqual([{ ...helium, from: '2026-12-18' }, { ...helium, from: '2027-01-12', cacheWritePico: 1_875_000 }]);
    expect(byModel('gemini-4-carbon')).toEqual([{ ...carbon, from: '2026-12-01' }, { ...carbon, from: '2027-01-12', cacheWritePico: 5_000_000 }]);
    // the code's default for the total stays $15: the 25 is written in the file
    const withoutTotal = text.replace('Iv23…', 'Iv23liAbCdEf0123456789').replace(/^ {2}daily_usd_total:[^\n]*\n(?: {40}#[^\n]*\n)*/m, '');
    expect(withoutTotal).not.toContain('daily_usd_total');
    expect(parseCloudConfig(withoutTotal, { version: '0.1.0' }).ai?.totalBudgetMicroUsd).toBe(15_000_000);
  });

  it.each([
    ['2026-12-31T23:59:59Z', false],
    ['2027-01-01T00:00:00Z', false],
    ['2027-01-11T23:59:59Z', false],
    ['2027-01-12T00:00:00Z', true],
    ['2027-06-01T12:00:00Z', true],
  ])("doctor's ai-config passes the shipped ai: block at %s, both models offered (cache writes priced: %s)", (at, cacheWrites) => {
    const ai = parseCloudConfig(read('cloud.yaml').replace('Iv23…', 'Iv23liAbCdEf0123456789'), { version: '0.1.0' }).ai!;
    const finding = (a: typeof ai) => aiConfigFinding(a, { now: Date.parse(at), runtime: 'runc' });
    const f = finding(ai);
    expect(f.status, f.detail).toBe('pass');
    expect(f.fix).toBeUndefined();
    expect(f.detail).toMatch(/gemini-helium, thinking medium, .*\$1\.50 input, \$7\.50 output/);
    expect(f.detail).toMatch(/gemini-4-carbon, thinking medium, .*\$4\.00 input, \$20\.00 output/);
    expect(f.detail.match(/cache write/g)?.length ?? 0).toBe(cacheWrites ? 2 : 0);
    // the check has teeth: without the 2027-01-12 lines it warns on every one of these days
    expect(finding({ ...ai, prices: ai.prices.filter((p) => p.from !== '2027-01-12') }).status).toBe('warn');
  });

  // (the local model, spec §13.17) the site's folder and sshd block, the model computer's tunnel and drop-in, the example, the runbook
  it("tmpfiles/halugraph-local.conf: the broker owns the socket's folder, the tunnel's group writes there, no setgid", () => {
    expect(tmpfilesLines(read('tmpfiles', 'halugraph-local.conf'))).toEqual([['d', path.posix.dirname(AI_LOCAL_SOCKET), '0770', 'halugraph-ai', 'halugraph-local', '-']]);
  });

  it('sshd/halugraph-local.conf: one Match block that allows unix sockets and nothing else, and ends itself', () => {
    const lines = read('sshd', 'halugraph-local.conf')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '' && !l.startsWith('#'));
    expect(lines[0]).toBe('Match User halugraph-local');
    expect(lines.at(-1)).toBe('Match all');
    const o = Object.fromEntries(lines.slice(1, -1).map((l) => [l.slice(0, l.indexOf(' ')), l.slice(l.indexOf(' ') + 1)]));
    expect(o).toEqual({
      AuthenticationMethods: 'publickey',
      AuthorizedKeysFile: '/etc/ssh/halugraph-local.keys',
      AllowStreamLocalForwarding: 'remote',
      // "no" would refuse the unix socket too (OpenSSH 9.6p1 and 10.2p1); PermitListen none refuses the ports instead
      AllowTcpForwarding: 'remote',
      PermitListen: 'none',
      AllowAgentForwarding: 'no',
      X11Forwarding: 'no',
      PermitTunnel: 'no',
      PermitTTY: 'no',
      PermitUserRC: 'no',
      MaxSessions: '0',
      StreamLocalBindMask: '0111',
      StreamLocalBindUnlink: 'yes',
      ClientAliveInterval: '15',
      ClientAliveCountMax: '3',
    });
  });

  it('local-model/halugraph-tunnel.service: a tunnel that notices when it carries nothing, never asks, never trusts a new host key, and always comes back', () => {
    const u = parseUnit(read('local-model', 'halugraph-tunnel.service').replace(/\\\n\s*/g, ''));
    const cmd = one(u, 'Service', 'ExecStart');
    expect(cmd).toMatch(/^\/usr\/bin\/ssh -F none -N -T /);
    for (const opt of ['BatchMode=yes', 'IdentitiesOnly=yes', 'StrictHostKeyChecking=yes', 'UserKnownHostsFile=/etc/halugraph-tunnel/known_hosts', 'ExitOnForwardFailure=yes', 'ServerAliveInterval=15', 'ServerAliveCountMax=3', 'ConnectTimeout=15']) expect(cmd, opt).toContain(` -o ${opt}`);
    expect(cmd).toContain(` -R ${AI_LOCAL_SOCKET}:127.0.0.1:8080 `);
    expect(cmd).toMatch(/ halugraph-local@<SITE-SSH>$/);
    for (const [k, v] of Object.entries({ User: 'halugraph-tunnel', Restart: 'always', RestartSec: '10', NoNewPrivileges: 'yes', ProtectSystem: 'strict', ProtectHome: 'yes', CapabilityBoundingSet: '', SystemCallFilter: '@system-service' })) expect(one(u, 'Service', k), k).toBe(v);
    expect(one(u, 'Unit', 'StartLimitIntervalSec')).toBe('0');
  });

  it("local-model/model-server.conf: an account of its own, loopback only, a memory limit; the operator's values are placeholders", () => {
    const u = parseUnit(read('local-model', 'model-server.conf'));
    for (const [k, v] of Object.entries({ User: '<MODEL-USER>', Group: '<MODEL-USER>', IPAddressDeny: 'any', IPAddressAllow: 'localhost', MemoryMax: '<MEMORY>' })) expect(one(u, 'Service', k), k).toBe(v);
  });

  it("the shipped cloud.yaml has ai.local as comments only, and it parses without the #", () => {
    const text = read('cloud.yaml').replace('Iv23…', 'Iv23liAbCdEf0123456789');
    expect(parseCloudConfig(text, { version: '0.1.0' }).ai).not.toHaveProperty('local');
    const on = text.replace(/^  # local:[^\n]*\n(?:  #   [^\n]*\n)+/m, (b) => b.replace(/^  # /gm, '  '));
    expect(parseCloudConfig(on, { version: '0.1.0' }).ai?.local).toEqual({ model: 'qwen4-35b-a3b', name: 'Qwen4 35B', contextTokens: 524288 });
  });

  it('the runbook turns ai.local on last, checks sshd before it reloads, gives every step a check and an undo, and says what a broker restart ends', () => {
    const text = runbookSection('A local model');
    const steps = text.split(/^\*\*(?=\d\. )/m).slice(1);
    expect(steps.map((t) => t[0])).toEqual(['1', '2', '3', '4', '5']);
    for (const t of steps) {
      expect(t, t.slice(0, 40)).toMatch(/^\*Check/m);
      expect(t, t.slice(0, 40)).toMatch(/^\*Undo/m);
    }
    expect(steps.slice(0, 4).join('')).not.toMatch(/cloud\.yaml|restart halugraph-(ai|gateway)/);
    expect(steps[2].indexOf('sudo sshd -t\n')).toBeGreaterThan(0);
    expect(steps[2].indexOf('sudo sshd -t\n')).toBeLessThan(steps[2].indexOf('systemctl reload ssh'));
    expect(steps[4].replace(/\s+/g, ' ')).toContain('also ends requests to Gemini that are not finished after 30 seconds');
    expect(steps[4].indexOf('doctor --no-probe --config')).toBeLessThan(steps[4].indexOf('restart halugraph-ai'));
    // a tunnel that is refused every 10 s can get its address banned: it always stops before its account or key goes
    expect(text.replace(/\s+/g, ' ')).toContain('undo step 4, then step 3');
    const stolen = text.slice(text.indexOf("**If the tunnel's key is stolen**"));
    expect(stolen.indexOf('systemctl stop halugraph-tunnel')).toBeGreaterThan(0);
    expect(stolen.indexOf('systemctl stop halugraph-tunnel')).toBeLessThan(stolen.indexOf('truncate -s 0'));
    // the sshd block is installed, removed and compared by release.sh under one name
    expect(text.match(/sshd_config\.d\/\S+/g)).toEqual(Array(2).fill('sshd_config.d/00-halugraph-local.conf'));
  });

  it("the runbook's ai.local lines, added as they stand at the end of ai:, parse", () => {
    const block = /```yaml\n([\s\S]*?)```/.exec(runbookSection('A local model'))?.[1] ?? '';
    const filled = block.replace('<served name>', 'some-model').replace('<what people see>', 'Some model').replace('<number>', '131072');
    // a site installed before ai.local was in the example has no commented lines
    const old = read('cloud.yaml').replace('Iv23…', 'Iv23liAbCdEf0123456789').replace(/^  # local:[^\n]*\n(?:  #   [^\n]*\n)+/m, '');
    expect(old).not.toContain('local:');
    expect(old.slice(old.search(/^ai:/m) + 3)).not.toMatch(/^\w/m);
    expect(parseCloudConfig(old + filled, { version: '0.1.0' }).ai?.local).toEqual({ model: 'some-model', name: 'Some model', contextTokens: 131072 });
  });

  it("the ai: block's comments: Google's tiers against a month at this budget, the key's network, the cache-write prices", () => {
    const comments = /^ai:[^\n]*\n((?:[ ]+[^\n]*\n)*)/m
      .exec(read('cloud.yaml'))![1]
      .split('\n')
      .map((l) => l.replace(/^[^#]*#?/, '').trim())
      .join(' ');
    expect(comments).toMatch(/25 × 31 = \$775/);
    expect(comments).toMatch(/Tier 1 pauses the whole billing account at \$250 a month, Tier 2 at \$2,000/);
    expect(comments).toMatch(/default 15/);
    expect(comments).toMatch(/\/64/);
    expect(comments).toMatch(/2027-01-12[^.]*cache writes[^.]*1\.25 times/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// libuv's thread pool (spec §13.3 Password sign-in: "The gateway runs with UV_THREADPOOL_SIZE=8")
// ---------------------------------------------------------------------------------------------------------------

/**
 * A preload that reports, once the launcher is done (`beforeExit`), the pool size the process asked for and — Linux,
 * from /proc — how many `libuv-worker` threads it really has. It first makes one call on the pool, so the pool exists
 * by then (created at its first use, with whatever UV_THREADPOOL_SIZE said at that moment).
 */
const POOL_PROBE = `import { readdirSync, readFileSync, stat } from 'node:fs';
let done = false;
process.on('beforeExit', () => {
  if (done) return;
  done = true;
  stat('.', () => {
    let threads = -1;
    try {
      threads = readdirSync('/proc/self/task').filter((t) => {
        try { return readFileSync('/proc/self/task/' + t + '/comm', 'utf8').trim() === 'libuv-worker'; } catch { return false; }
      }).length;
    } catch {}
    process.stderr.write('HLG_POOL ' + JSON.stringify({ env: process.env.UV_THREADPOOL_SIZE ?? null, threads }) + '\\n');
  });
});
`;

describe("libuv's thread pool: password checks never hold up the gateway's file I/O (spec §13.3 Password sign-in)", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg pool ü-'));
    await fsp.writeFile(path.join(dir, 'pool-probe.mjs'), POOL_PROBE);
  });
  afterAll(async () => {
    await removeTree(dir);
  });

  /**
   * bin/halugraph-cloud.js `gateway` with `env`, as the probe saw it — the launcher sets the pool for `gateway` and `dev`
   * only (spec §13.3); a bogus flag makes the gateway exit 2 before it listens. The other subcommands are covered by
   * scripts/build.test.ts.
   */
  async function launch(env: Record<string, string>): Promise<{ env: string | null; threads: number }> {
    const child = spawnNodeWatched(['--import', pathToFileURL(path.join(dir, 'pool-probe.mjs')).href, path.join(REPO, 'bin', 'halugraph-cloud.js'), 'gateway', '--definitely-bogus'], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? '', HOME: dir, HALUGRAPH_HOME: path.join(dir, 'home'), HALUGRAPH_FROM_SOURCE: '1', ...env },
    });
    let out = '';
    child.stdout!.on('data', (d) => (out += d));
    child.stderr!.on('data', (d) => (out += d));
    const code = await new Promise<number | null>((r) => child.once('exit', (c) => r(c)));
    const m = /^HLG_POOL (.*)$/m.exec(out);
    expect(m, `exit ${code}:\n${out}`).not.toBeNull();
    return JSON.parse(m![1]) as { env: string | null; threads: number };
  }

  it('the gateway unit sets UV_THREADPOOL_SIZE=8 (4 scrypt checks would otherwise hold all 4 default threads)', () => {
    expect(unit('halugraph-gateway.service').Service.Environment).toEqual(['UV_THREADPOOL_SIZE=8']);
    // the drop-in of auth: password keeps it (it resets LoadCredential= only)
    expect(dropIn('halugraph-gateway.service').Service.Environment).toBeUndefined();
  });

  it('the launcher asks for 8 threads when nothing says otherwise (also `halugraph-cloud dev`), and keeps a value it is given', async () => {
    expect((await launch({})).env).toBe('8');
    expect((await launch({ UV_THREADPOOL_SIZE: '' })).env).toBe('8'); // empty is libuv's 1 thread: treated as unset
    expect((await launch({ UV_THREADPOOL_SIZE: '3' })).env).toBe('3');
    expect((await launch({ UV_THREADPOOL_SIZE: '16' })).env).toBe('16');
  }, 60_000);

  // /proc names libuv's threads on Linux only (cloud mode runs on Linux, spec §13); the env check above runs everywhere
  it.runIf(process.platform === 'linux')('…before anything used the pool: the process really has that many libuv threads (Linux: /proc/self/task)', async () => {
    expect((await launch({})).threads).toBe(8);
    expect((await launch({ UV_THREADPOOL_SIZE: '3' })).threads).toBe(3);
  }, 60_000);

  it('the launcher sets it before its first await (the pool is created at its first use and never resized)', () => {
    const text = fs.readFileSync(path.join(REPO, 'bin', 'halugraph-cloud.js'), 'utf8');
    const set = text.indexOf("process.env.UV_THREADPOOL_SIZE = '8'");
    expect(set).toBeGreaterThan(0);
    expect(set).toBeLessThan(text.indexOf('await '));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// auth: password — the demo setup without GitHub (spec §13.3 "Password sign-in", §13.9)
// ---------------------------------------------------------------------------------------------------------------

const PASSWORD_DIR = path.join(DEPLOY, 'auth-password');
const DROP_IN = 'auth-password.conf';
/** The drop-ins of deploy/ornio/auth-password/, as `<unit>.d/auth-password.conf` (where they go under /etc/systemd/system/). */
const dropIns = (): string[] =>
  (fs.readdirSync(PASSWORD_DIR, { recursive: true }) as string[])
    .map((f) => f.split(path.sep).join('/'))
    .filter((f) => fs.statSync(path.join(PASSWORD_DIR, f)).isFile())
    .sort();
const dropIn = (unitName: string) => parseUnit(fs.readFileSync(path.join(PASSWORD_DIR, `${unitName}.d`, DROP_IN), 'utf8'));
/**
 * The values of a list setting once systemd applied the unit and then its drop-in (systemd.unit(5)): the drop-in's lines
 * come after the unit's, and an empty assignment (`LoadCredential=`) empties the list so far.
 */
function effectiveList(...lists: (string[] | undefined)[]): string[] {
  const out: string[] = [];
  for (const v of lists.flatMap((l) => l ?? [])) {
    if (v === '') out.length = 0;
    else out.push(v);
  }
  return out;
}
const credentialName = (line: string) => line.split(':')[0];

/** The shipped cloud.yaml as the demo path of the runbook edits it: `auth: password`, the `github:` block deleted. */
function passwordModeCloudYaml(text: string): string {
  const out: string[] = [];
  let inGithub = false;
  for (const line of text.split('\n')) {
    if (inGithub && /^\s+\S/.test(line)) continue; // the block's continuation lines
    inGithub = false;
    if (line.startsWith('github:')) {
      inGithub = true;
      continue;
    }
    out.push(line.startsWith('auth:') ? 'auth: password' : line);
  }
  return out.join('\n');
}

/** The runbook's demo section (its blocks and its text). */
const DEMO_SECTION = 'Demo setup without GitHub (`auth: password`)';
function demoText(): string {
  const text = read('README.md');
  const start = text.indexOf(`\n## ${DEMO_SECTION}\n`);
  expect(start, `a section "## ${DEMO_SECTION}"`).toBeGreaterThan(0);
  const end = text.indexOf('\n## ', start + 4);
  return end < 0 ? text.slice(start) : text.slice(start, end);
}

describe('auth: password needs no GitHub credential (spec §13.3 Password sign-in, §13.9)', () => {
  it('ships one drop-in for each unit that loads a GitHub credential, and nothing else', () => {
    const withGithub = fs
      .readdirSync(path.join(DEPLOY, 'systemd'))
      .filter((name) => (unit(name).Service?.LoadCredential ?? []).some((c) => credentialName(c).startsWith('github-')))
      .sort();
    expect(withGithub).toEqual(['halugraph-gateway.service', 'halugraph-wsd.service']);
    expect(dropIns()).toEqual(withGithub.map((name) => `${name}.d/${DROP_IN}`));
  });

  it('each drop-in resets LoadCredential= first: no GitHub credential is loaded (a missing credential file fails a unit), the gateway keeps its session key', () => {
    for (const name of ['halugraph-gateway.service', 'halugraph-wsd.service']) {
      const d = dropIn(name);
      // the drop-in changes the credentials and nothing else: the hardening stays the unit's
      expect(Object.keys(d), name).toEqual(['Service']);
      expect(Object.keys(d.Service), name).toEqual(['LoadCredential']);
      expect(d.Service.LoadCredential[0], `${name}: the reset comes first`).toBe('');
      const loaded = effectiveList(unit(name).Service.LoadCredential, d.Service.LoadCredential);
      expect(loaded.filter((c) => credentialName(c).startsWith('github-')), name).toEqual([]);
      // what stays is the unit's own line, word for word
      for (const c of loaded) expect(unit(name).Service.LoadCredential, name).toContain(c);
    }
    expect(effectiveList(unit('halugraph-gateway.service').Service.LoadCredential, dropIn('halugraph-gateway.service').Service.LoadCredential)).toEqual([
      'session-key:/etc/halugraph/credentials/session-key',
    ]);
    expect(effectiveList(unit('halugraph-wsd.service').Service.LoadCredential, dropIn('halugraph-wsd.service').Service.LoadCredential)).toEqual([]);
  });

  it('the effective list follows systemd: an empty assignment empties what came before', () => {
    expect(effectiveList(['a:/x', 'b:/y'], ['', 'b:/y'])).toEqual(['b:/y']);
    expect(effectiveList(['a:/x'], [''])).toEqual([]);
    expect(effectiveList(['a:/x'], ['b:/y'])).toEqual(['a:/x', 'b:/y']); // without the reset a drop-in only adds
    expect(effectiveList(undefined, undefined)).toEqual([]);
  });

  it('the shipped cloud.yaml says auth: github; the demo edit (auth: password, the github: block deleted) is accepted as it is', () => {
    const shipped = parseCloudConfig(read('cloud.yaml').replace('Iv23…', 'Iv23liAbCdEf0123456789'), { version: '0.1.0' });
    expect(shipped.auth).toBe('github');
    const demo = passwordModeCloudYaml(read('cloud.yaml'));
    // no github: key is left (haluworld's repository legitimately lives on github.com)
    expect(demo).not.toMatch(/^github:|Iv23|app_id/m);
    expect(demo).toMatch(/^auth: password$/m);
    const cfg = parseCloudConfig(demo, { version: '0.1.0' });
    expect(cfg.projectTemplates?.map((t) => t.id)).toEqual(['haluworld']);
    expect(cfg.auth).toBe('password');
    expect(cfg.publicUrl).toBe('https://halugraph.com');
    expect(cfg.backend).toBe('docker');
    expect(cfg.aclPath).toBe('/etc/halugraph/acl.yaml');
  });

  it('the runbook has the demo path: no GitHub App, the session key only, auth: password, the drop-ins installed where systemd reads them', () => {
    const demo = demoText();
    const blocks = runbookBlocks().filter((b) => b.section === DEMO_SECTION);
    expect(blocks.length).toBeGreaterThanOrEqual(3);
    const body = blocks.map((b) => b.body).join('\n');
    // no GitHub secret is made, installed or loaded on this path; the session key is
    expect(body).not.toMatch(/github-client-secret|github-app-key|private-key\.pem/);
    expect(body).toContain("sudo sh -c 'umask 077; head -c 32 /dev/urandom > /etc/halugraph/credentials/session-key'");
    // cloud.yaml: auth: password and the github: block deleted (what passwordModeCloudYaml does)
    expect(demo).toMatch(/`auth: password`/);
    expect(demo).toMatch(/delete\s+the\s+`github:`\s+block/);
    // each drop-in to /etc/systemd/system/<unit>.d/, then daemon-reload
    for (const f of dropIns()) {
      expect(body, f).toContain(`sudo install -D -m 0644 -o root -g root ~/halugraph-build/deploy/ornio/auth-password/${f} /etc/systemd/system/${f}`);
    }
    const config = blocks.find((b) => b.body.includes(`sudo install -D -m 0644 -o root -g root ~/halugraph-build/deploy/ornio/auth-password/`))!.body;
    expect(config.indexOf('sudo systemctl daemon-reload')).toBeGreaterThan(config.lastIndexOf('/etc/systemd/system/halugraph-wsd.service.d/'));
    expect(config.indexOf('sudo systemctl enable')).toBeGreaterThan(config.indexOf('sudo systemctl daemon-reload'));
    // why: a credential file that is missing stops the unit
    expect(demo).toMatch(/243\/CREDENTIALS/);
    expect(demo).toMatch(/empty\s+`LoadCredential=`/);
    // the GitHub App step is skipped, the rest is the same
    expect(demo).toMatch(/2\. The GitHub App.*skip/i);
  });

  it('the runbook makes the users with acl passwd (an admin with --role admin) after the first release, and checks the file', () => {
    const blocks = runbookBlocks().filter((b) => b.section === DEMO_SECTION);
    const body = blocks.map((b) => b.body).join('\n');
    // the example's placeholder hashes make a file invalid, and acl passwd never edits an invalid file: never installed
    expect(body).not.toContain('acl-password.yaml');
    expect(demoText()).toMatch(/the first one\s+creates `\/etc\/halugraph\/acl\.yaml`/);
    const users = blocks.find((b) => /acl passwd/.test(b.body));
    expect(users, 'a block that runs acl passwd').toBeDefined();
    expect(users!.body).toMatch(/^sudo halugraph-cloud acl passwd \S+ --role admin$/m);
    expect(users!.body).toMatch(/^sudo halugraph-cloud acl passwd \S+$/m);
    expect(users!.body).toContain('sudo halugraph-cloud acl check');
    // halugraph-cloud exists once /opt/halugraph/current does (the first release, step 7): the users come after it,
    // the drop-ins before it (release.sh starts the units)
    expect(users!.before).toMatch(/\*\*After step 7: the users\.\*\*/);
    const config = blocks.findIndex((b) => b.body.includes('/etc/systemd/system/halugraph-gateway.service.d/auth-password.conf'));
    expect(config).toBeGreaterThanOrEqual(0);
    expect(config).toBeLessThan(blocks.indexOf(users!));
    expect(blocks[config].before).toMatch(/\*\*Instead of step 6: configuration and units\.\*\*/);
  });

  it('the users block works as written: acl passwd creates the password file (0640) and adds each user, acl check passes; the shipped example is refused', async () => {
    const root = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-demo-acl-')));
    tmpDirs.push(root);
    const cloudYaml = path.join(root, 'cloud.yaml');
    await fsp.writeFile(cloudYaml, passwordModeCloudYaml(read('cloud.yaml')), { mode: 0o640 });
    const aclPath = path.join(root, 'etc halugraph ✨', 'acl.yaml');
    await fsp.mkdir(path.dirname(aclPath));
    // the demo cloud.yaml with its ACL moved into the temp folder; insecure_dev only so that `acl check` accepts the
    // test's user as the owner of the installed file (on the host it is root's)
    const config = { ...parseCloudConfig(fs.readFileSync(cloudYaml, 'utf8'), { version: '0.1.0' }), aclPath, insecureDev: true };
    const password = (login: string) => `${login} has a demo password ✨`;
    const run = async (argv: string[], typed: string) => {
      let out = '';
      const io: CliIo = {
        stdout: (s) => void (out += s),
        stderr: (s) => void (out += s),
        loadConfig: async () => config,
        // not a terminal: one line of stdin (sudo … < file, or a pipe)
        secrets: { isTTY: false, hidden: () => Promise.reject(new Error('no terminal')), line: async () => typed },
      };
      return { code: await runAclCli([...argv, '--config', cloudYaml], io), out };
    };
    // the block's lines, as the operator runs them (sudo aside)
    const block = runbookBlocks().find((b) => b.section === DEMO_SECTION && /acl passwd/.test(b.body))!;
    const lines = block.body
      .split('\n')
      .filter((l) => l.startsWith('sudo halugraph-cloud acl '))
      .map((l) => l.replace(/^sudo halugraph-cloud /, '').trim().split(/\s+/));
    expect(lines.map((l) => l.slice(0, 2).join(' '))).toEqual(['acl passwd', 'acl passwd', 'acl check']);
    for (const argv of lines) {
      const r = await run(argv, argv[1] === 'passwd' ? password(argv[2]) : '');
      expect(r.code, `${argv.join(' ')}: ${r.out}`).toBe(0);
      expect(r.out).not.toContain('scrypt$'); // never a hash on the screen
      expect(r.out).not.toContain('demo password');
    }
    expect(fs.statSync(aclPath).mode & 0o777).toBe(0o640);
    const parsed = parseAcl(fs.readFileSync(aclPath, 'utf8'), config.limitsMax, 'password');
    expect(parsed.ok, JSON.stringify(parsed)).toBe(true);
    const users = (parsed as { ok: true; acl: { users: { login?: string; password?: string; role: string }[] } }).acl.users;
    const [admin, user] = lines.filter((l) => l[1] === 'passwd').map((l) => l[2]);
    expect(users.map((u) => [u.login, u.role])).toEqual([
      [admin, 'admin'],
      [user, 'user'],
    ]);
    for (const u of users) expect(verifyPasswordSync(u.password!, password(u.login!)), u.login).toBe(true);

    // the example as shipped: its placeholder hashes make it invalid, and acl passwd never edits an invalid file
    const copy = path.join(root, 'acl-password.yaml');
    await fsp.writeFile(copy, read('acl-password.yaml'));
    const refused = await run(['acl', 'passwd', 'alice', '--role', 'admin', '--file', copy], password('alice'));
    expect(refused.code, refused.out).toBe(1);
    expect(refused.out).toMatch(/salt/);
    expect(fs.readFileSync(copy, 'utf8')).toBe(read('acl-password.yaml'));
  });

  it('the runbook says what changes for users and for the operator (Push in the workspace, the demo warning, switching back)', () => {
    const demo = demoText();
    for (const s of [
      'Wrong login or password',
      'git config --global credential.helper store',
      'ssh-keygen',
      'New project from GitHub',
      'halugraph-cloud doctor',
      'meant for demos',
      'auth: github',
    ]) {
      expect(demo, s).toContain(s);
    }
    // switching to GitHub later removes the drop-ins again
    expect(demo).toContain('sudo rm /etc/systemd/system/halugraph-gateway.service.d/auth-password.conf /etc/systemd/system/halugraph-wsd.service.d/auth-password.conf');
  });

  it('the runbook says what a password reset and a revoke do (spec §13.3: a new password ends the sessions; a revoke stands until that user\'s own entry changes)', () => {
    const demo = demoText().replace(/\s+/g, ' ');
    // a reset of a leaked password needs nothing else: the sessions signed in with the old one end
    expect(demo).toMatch(/new password ends (all of )?that user's sessions/);
    expect(demo).toMatch(/password-changed/);
    // a revoke keeps someone out while other users are added or get new passwords; their own entry changing lifts it
    expect(demo).toMatch(/users revoke <login>/);
    expect(demo).toMatch(/another user's `acl passwd`[^.]*never lifts it/);
    expect(demo).toMatch(/until that user's own entry changes/);
    // the old text (any edit of the file lifts every revoke) is gone
    expect(demo).not.toMatch(/until the ACL file's SHA-256 changes/);
  });
});

const SYSTEMD_USER = process.env.HALUGRAPH_TEST_SYSTEMD_USER === '1';

/**
 * Opt-in (`HALUGRAPH_TEST_SYSTEMD_USER=1`, Linux with a systemd user manager): the drop-ins under a real systemd. A probe
 * unit per halugraph unit carries that unit's LoadCredential= lines (the credentials folder moved into a temp folder
 * that holds a session key only — no GitHub credential, as on a demo host) and runs a shell that lists
 * $CREDENTIALS_DIRECTORY. It lives in `$XDG_RUNTIME_DIR/systemd/user/` for the test only and is removed afterwards.
 */
describe.skipIf(!SYSTEMD_USER || LINUX_ONLY)('the drop-ins under a real systemd (opt-in HALUGRAPH_TEST_SYSTEMD_USER=1: probe units in the user manager; Linux only)', () => {
  const runtime = process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.()}`;
  const unitDir = path.join(runtime, 'systemd', 'user');
  const made: string[] = [];
  const probes: string[] = [];
  const systemctl = (args: string[]) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn('systemctl', ['--user', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
      child.stderr.setEncoding('utf8').on('data', (d: string) => (out += d));
      child.on('close', (code) => resolve({ code, out }));
    });
  afterAll(async () => {
    for (const p of made) await removeTree(p);
    await systemctl(['daemon-reload']);
    // a probe that failed stays listed ("not-found failed") until this
    if (probes.length) await systemctl(['reset-failed', ...probes]);
  });

  it('a unit whose GitHub credential file is missing does not start (243/CREDENTIALS); with its drop-in it starts with the session key only (the gateway) or none (wsd)', async () => {
    const root = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-dropin-')));
    tmpDirs.push(root);
    const creds = path.join(root, 'credentials');
    await fsp.mkdir(creds, { mode: 0o700 });
    await fsp.writeFile(path.join(creds, 'session-key'), Buffer.alloc(32, 7), { mode: 0o400 });
    const moved = (line: string) => line.replace('/etc/halugraph/credentials/', `${creds}/`);
    const tag = `hlg-test-dropin-${process.pid}-${Date.now().toString(36)}`;
    await fsp.mkdir(unitDir, { recursive: true });
    for (const name of ['halugraph-gateway.service', 'halugraph-wsd.service']) {
      const probe = `${tag}-${name}`;
      const out = path.join(root, `${name}.out`);
      const lines = unit(name).Service.LoadCredential.map((c) => `LoadCredential=${moved(c)}`);
      const unitFile = path.join(unitDir, probe);
      made.push(unitFile, `${unitFile}.d`);
      probes.push(probe);
      await fsp.writeFile(
        unitFile,
        // `$$` is systemd's escape for `$`: the shell, not systemd, expands the variable
        ['[Service]', 'Type=oneshot', `ExecStart=/bin/sh -c 'echo "dir=$\${CREDENTIALS_DIRECTORY:-none}" > "${out}"; [ -n "$$CREDENTIALS_DIRECTORY" ] && ls "$$CREDENTIALS_DIRECTORY" >> "${out}"; exit 0'`, ...lines, ''].join('\n'),
      );
      await systemctl(['daemon-reload']);
      const without = await systemctl(['start', probe]);
      expect(without.code, `${name} without the drop-in: ${without.out}`).not.toBe(0);
      expect((await systemctl(['show', '-p', 'ExecMainStatus', probe])).out.trim()).toBe('ExecMainStatus=243'); // EXIT_CREDENTIALS
      expect(fs.existsSync(out)).toBe(false);
      await systemctl(['reset-failed', probe]);

      await fsp.mkdir(`${unitFile}.d`);
      const dropInText = fs.readFileSync(path.join(PASSWORD_DIR, `${name}.d`, DROP_IN), 'utf8');
      await fsp.writeFile(path.join(`${unitFile}.d`, DROP_IN), moved(dropInText));
      await systemctl(['daemon-reload']);
      const withDropIn = await systemctl(['start', probe]);
      expect(withDropIn.code, `${name} with the drop-in: ${withDropIn.out}`).toBe(0);
      const seen = fs.readFileSync(out, 'utf8').trim().split('\n');
      if (name === 'halugraph-gateway.service') {
        expect(seen[0]).toMatch(/^dir=\//);
        expect(seen.slice(1)).toEqual(['session-key']);
      } else {
        expect(seen).toEqual(['dir=none']); // no credential at all: systemd sets no $CREDENTIALS_DIRECTORY
      }
    }
  });
});

/** The runbook's fenced blocks with the prose just before each. */
function runbookBlocks(): { lang: string; body: string; before: string; section: string }[] {
  const text = read('README.md');
  const out: { lang: string; body: string; before: string; section: string }[] = [];
  const re = /^( *)```(\w*)\n([\s\S]*?)^\1```/gm;
  let last = 0;
  let section = '';
  for (const m of text.matchAll(re)) {
    const before = text.slice(last, m.index);
    const headings = [...before.matchAll(/^## (.+)$/gm)];
    if (headings.length) section = headings[headings.length - 1][1];
    out.push({ lang: m[2], body: m[3], before, section });
    last = m.index! + m[0].length;
  }
  return out;
}

const VERSIONS_ENV = fs.readFileSync(path.join(REPO, 'deploy', 'workspace', 'versions.env'), 'utf8');
/** The pins of deploy/workspace/versions.env, in file order. */
function pinKeys(): string[] {
  return [...VERSIONS_ENV.matchAll(/^([A-Z0-9_]+)=/gm)].map((m) => m[1]);
}
/** *(plugins)* versions.env's plugin pin `key`. */
const pluginPin = (key: string) => new RegExp(`^${key}=(.*)$`, 'm').exec(VERSIONS_ENV)?.[1] ?? '';
/** *(plugins)* The plugin check's ok line for the repository's pins (deploy/workspace/claude-plugins-check.cjs). */
const PLUGINS_OK_LINE = `claude plugins: ok (2 plugins, 20 skills @ ${pluginPin('CLAUDE_PLUGINS_OFFICIAL_COMMIT').slice(0, 7)} ${pluginPin('CLAUDE_AGENT_SKILLS_COMMIT').slice(0, 7)})`;
/** versions.env with every pin filled in (what the operator's step leaves on the host). */
function filledVersions(): string {
  return VERSIONS_ENV.replace(/^([A-Z0-9_]+)=UNSET$/gm, (_l, key: string) => `${key}=${fakePin(key)}`);
}
function fakePin(key: string): string {
  if (key === 'UBUNTU_DIGEST') return `sha256:${'ab12'.repeat(16)}`;
  if (key.startsWith('NODE_SHA256')) return (key.endsWith('ARM64') ? 'c0ffee' : 'decaf0').repeat(10) + 'abcd';
  if (key === 'NODE_VERSION') return '22.20.0';
  return '2.1.0';
}

const APPROVAL = /Needs the host owner's approval\./;
const READ_ONLY_ROOT = /^sudo (docker (version|info|ps|network ls)|cat |runc --version|aa-status --enabled|iptables -S|ip6tables -S|apache2ctl -S|losetup -l)/;

describe('the operator runbook (deploy/ornio/README.md)', () => {
  it('names every file of deploy/ornio', () => {
    const text = read('README.md');
    const files = (fs.readdirSync(DEPLOY, { recursive: true }) as string[]).map((f) => f.split(path.sep).join('/')).filter((f) => fs.statSync(path.join(DEPLOY, f)).isFile() && f !== 'README.md');
    for (const f of files) expect(text, f).toContain(`\`${f}\``);
  });

  it('both manual checklists try a real New project → Start from → haluworld (only production clones it from GitHub)', () => {
    const text = read('README.md');
    const checklists = [...text.matchAll(/\*\*(?:Manual checklist|Checklist)\*\*[^\n]*\n\n((?:- \[ \][^\n]*\n(?: {6}[^\n]*\n)*)+)/g)].map((m) => m[1].replace(/\s+/g, ' '));
    expect(checklists).toHaveLength(2);
    for (const list of checklists) {
      expect(list).toMatch(/New project → Start from → haluworld/);
      expect(list).not.toMatch(/New project → Template/);
      expect(list).toMatch(/`git remote` prints nothing/);
      expect(list).toMatch(/the first Push asks where to send it/);
    }
  });

  it('(zip, spec §13.15) both checklists try Download .zip and Upload a .zip, the backups line is the owner\'s sentence, and Explorer\'s Extract all is checked by hand', () => {
    const text = read('README.md');
    const checklists = [...text.matchAll(/\*\*(?:Manual checklist|Checklist)\*\*[^\n]*\n\n((?:- \[ \][^\n]*\n(?: {6}[^\n]*\n)*)+)/g)].map((m) => m[1].replace(/\s+/g, ' '));
    for (const list of checklists) {
      expect(list).toMatch(/Download \.zip…/);
      expect(list).toMatch(/New project → Start from → Upload a \.zip/);
    }
    expect(text).toContain('"halugraph.com keeps no backups — Push or Download .zip is your backup."');
    expect(text).not.toMatch(/Push is your backup|Push is every user's backup/);
    expect(text).toMatch(/Explorer[^\n]*\*\*Extract all\*\*/);
    // the open questions of spec §13.12's zip rows, each named in the runbook's measurement list
    for (const fact of ['95 MiB `PUT`', 'origin reset', '100–120 s', '2 GB download', '200 000-entry', 'delta-bomb', '`Content-Length` or chunked']) expect(text, fact).toContain(fact);
  });

  it('every block that runs sudo is marked "Needs the host owner\'s approval." right before it', () => {
    const blocks = runbookBlocks().filter((b) => /^\s*sudo\s/m.test(b.body) || /\|\s*sudo\s/.test(b.body));
    expect(blocks.length).toBeGreaterThan(8);
    for (const b of blocks) expect(b.before, `${b.section}\n${b.body.slice(0, 200)}`).toMatch(APPROVAL);
  });

  it('the preflight is read-only: its own-user block has no sudo, its root block only reads', () => {
    const pre = runbookBlocks().filter((b) => b.section.startsWith('0. Preflight'));
    expect(pre).toHaveLength(2);
    expect(pre[0].body).not.toMatch(/\bsudo\b/);
    for (const cmd of ['rm ', 'mv ', 'install ', 'tee ', 'chmod', 'chown', 'systemctl (start|stop|restart|enable|reload)', 'apt', '>']) {
      expect(pre[0].body, cmd).not.toMatch(new RegExp(`(^|[;&|]\\s*)${cmd}`, 'm'));
    }
    const rootLines = pre[1].body.split('\n').filter((l) => l.trim() !== '');
    for (const l of rootLines) expect(l, l).toMatch(READ_ONLY_ROOT);
    expect(pre[1].before).toMatch(APPROVAL);
  });

  it('installs every unit and points release.sh at the copied build', () => {
    const text = read('README.md');
    for (const u of fs.readdirSync(path.join(DEPLOY, 'systemd'))) expect(text, u).toContain(`deploy/ornio/systemd/${u}`);
    expect(text).toContain('sudo sh ~/halugraph-build/deploy/ornio/release.sh ~/halugraph-build');
    expect(text).toMatch(/--rollback/);
  });

  it('fills in deploy/workspace/versions.env on the host before the first release (every pin, as its header says)', () => {
    const text = read('README.md');
    const blocks = runbookBlocks();
    const pinStep = blocks.findIndex((b) => /deploy\/workspace\/versions\.env/.test(b.body) && /UBUNTU_DIGEST/.test(b.body));
    const releaseStep = blocks.findIndex((b) => b.body.includes('sudo sh ~/halugraph-build/deploy/ornio/release.sh ~/halugraph-build'));
    expect(pinStep, 'a block that fills in versions.env').toBeGreaterThanOrEqual(0);
    expect(pinStep).toBeLessThan(releaseStep);
    for (const key of pinKeys()) expect(blocks[pinStep].body + text, key).toContain(key);
    // the header's ways of finding each pin, as commands
    for (const cmd of ['docker image inspect', 'nodejs.org/dist/index.json', 'SHASUMS256.txt', 'npm view @anthropic-ai/claude-code version', 'npm view @openai/codex version', 'npm view opencode-ai version', 'npm view @playwright/test version', 'install --dry-run chromium firefox webkit']) {
      expect(text, cmd).toContain(cmd);
    }
    // the next rsync of a build would bring UNSET back: the values go into the repository
    expect(text).toMatch(/commit/i);
  });

  it('(OpenCode) its pin moves only after the opt-in suite passed with that version; the manual checklist signs OpenCode in with a device code', () => {
    const text = read('README.md');
    const flat = text.replace(/\s+/g, ' ');
    // the pin is a checked version (src/server/terminal/agents.ts); a newer one is checked on a development machine first
    expect(text).toContain('npm view opencode-ai version');
    expect(flat).toMatch(/run the opt-in suite with that version first[^.]*`HALUGRAPH_TEST_OPENCODE`/);
    expect(flat).toMatch(/add it to `OPENCODE_CHECKED_VERSIONS`[^.]*before[^.]*`OPENCODE_VERSION`/);
    expect(flat).toContain('templates/PROCESS.md');
    // the smoke's two OpenCode lines, as release.sh checks them
    expect(flat).toMatch(/`opencode <version>`[^.]*`opencode autoupdate: off`/);
    // the GitHub checklist: OpenCode's sign-in inside a workspace (spec §13.11)
    const checklist = text.slice(text.indexOf('**Manual checklist**'));
    const item = checklist.split('\n- [ ] ').find((i) => i.includes('opencode auth login'));
    expect(item, 'a checklist item with opencode auth login').toBeDefined();
    const one = item!.replace(/\s+/g, ' ');
    expect(one).toMatch(/device code/);
    expect(one).toMatch(/the launcher's hint goes away/);
    expect(one).toMatch(/the next Start passes the prompt/);
  });

  it('makes /srv/halugraph and its mnt/ root 0700 (no host account traverses into a mounted home), never 0711', () => {
    const text = read('README.md');
    expect(text).toContain('sudo install -d -m 0700 -o root -g root /srv/halugraph /srv/halugraph/mnt');
    // (halugraph AI, spec §13.17) 0711 is wsd's run folder's ws/ only (its tmpfiles line), never the volumes' folders
    for (const line of text.split('\n').filter((l) => l.includes('0711'))) {
      expect(line, line).not.toMatch(/\/srv\b|mnt\//);
      expect(line, line).toMatch(/ws\/|halugraph-wsd/);
    }
  });

  it('keeps nightly updatedb out of the volumes (PRUNEPATHS), notes fail2ban / ufw, and the admin socket', () => {
    const text = read('README.md');
    const prune = runbookBlocks().find((b) => /PRUNEPATHS/.test(b.body) && /\/etc\/updatedb\.conf/.test(b.body));
    expect(prune, 'a block that adds the mount folder to PRUNEPATHS').toBeDefined();
    expect(prune!.body).toContain('/srv/halugraph/mnt');
    expect(prune!.before).toMatch(APPROVAL);
    expect(text).toMatch(/fail2ban/);
    expect(text).toMatch(/ufw/);
    expect(text).toContain('/run/halugraph-wsd/admin.sock');
    // the volume commands go through wsd; --stop makes the stop and the work one step
    expect(text).toContain('sudo halugraph-cloud volume check <login> --stop');
    expect(text).toContain('sudo halugraph-cloud volume shrink <login> <gb> --stop');
    expect(text).toMatch(/under maintenance/);
  });

  it('explains that a stop of wsd waits for volume maintenance: release.sh refuses (--force), 6 h, the operator\'s call', () => {
    const text = read('README.md');
    expect(text).toMatch(/Volume maintenance and restarts/);
    expect(text).toMatch(/KillMode=mixed/);
    expect(text).toMatch(/TimeoutStopSec=6h/);
    expect(text).toMatch(/`--force`/);
    expect(text).toMatch(/operator's call/);
    expect(text).toMatch(/--timeout <n>h/);
    expect(read('release.sh')).toMatch(/--force/);
    // never the claim that a host shutdown waits 6 h: reboot.target / poweroff.target force it after 30 min
    expect(text).not.toMatch(/host shutdown[^.]*waits up to 6/i);
    expect(text).toMatch(/JobTimeoutSec=30min/);
    expect(text).toMatch(/reboot-force/);
    expect(text).toMatch(/do not reboot or power off while wsd's `ping` lists maintenance/i);
    expect(text).toMatch(/halugraph-cloud doctor` warns/);
    // while wsd waits, admin.sock answers ping only; release.sh refuses a wsd that does not answer unless inactive / failed
    expect(text).toMatch(/stopping: true/);
    expect(text).toMatch(/`inactive` or `failed`/);
  });

  it('names the credential every unit loads, as its LoadCredential= line', () => {
    const text = read('README.md');
    let n = 0;
    for (const name of fs.readdirSync(path.join(DEPLOY, 'systemd'))) {
      for (const c of unit(name).Service?.LoadCredential ?? []) {
        const cred = c.split(':')[0];
        const line = text.split('\n').find((l) => l.includes(name) && l.includes(`LoadCredential=${cred}`));
        expect(line, `${name}: LoadCredential=${cred}`).toBeDefined();
        n++;
      }
    }
    // github-client-secret, session-key (gateway), github-app-key (wsd); (halugraph AI) gemini-api-key, cloud.yaml (the broker)
    expect(n).toBe(5);
  });

  it('covers the GitHub App settings of §13.3 and the Cloudflare settings of §13.9', () => {
    const text = read('README.md');
    for (const s of [
      'https://halugraph.com/_/auth/callback',
      'Expire user authorization tokens',
      'Request user authorization (OAuth) during installation',
      'Enable Device Flow',
      'Contents: Read and write',
      'Any account',
      'Full (strict)',
      'Authenticated Origin Pulls',
      'uploaded certificate',
      'WebSockets',
      'Rocket Loader',
      'Email Obfuscation',
      'Server-Side Excludes',
      'Early Hints',
      'Speed Brain',
      'Always Online',
      'Bot Fight Mode',
      'bypass cache',
      'Origin CA',
    ]) {
      expect(text, s).toContain(s);
    }
  });
});

/** The runbook's section `## <title>` (up to the next `## ` heading). */
function runbookSection(title: string): string {
  const text = read('README.md');
  const start = text.indexOf(`\n## ${title}\n`);
  if (start < 0) throw new Error(`runbook section "${title}" not found`);
  const rest = text.slice(start + 1);
  const end = rest.slice(3).search(/\n## /);
  return end < 0 ? rest : rest.slice(0, end + 3);
}

describe('the runbook on published sites (deploy/ornio/README.md, spec §13.13)', () => {
  const flat = (t: string) => t.replace(/\s+/g, ' ');

  it('names the domain, its wildcard, the vhosts, the PSL record, the mail records and the order release first', () => {
    const text = flat(read('README.md'));
    for (const s of ['a2ensite halugraph-publish', 'halugraph.cc', '*.halugraph.cc', '_psl', 'v=spf1 -all', 'release first', 'Emergency takedown', 'apache/halugraph-publish.conf', 'apache/halugraph-publish-cf-ranges.conf']) {
      expect(text, s).toContain(s);
    }
    // the mail records of §13.13 (the domain sends no mail) and its DMARC
    expect(text).toContain('MX 0 .');
    expect(text).toContain('_dmarc');
    expect(text).toContain('v=DMARC1; p=reject');
  });

  it('step 0 asks for the Public Suffix List entry; step 8 adds the third zone; step 9 installs the vhost; step 10 checks it', () => {
    expect(flat(runbookSection('0. Preflight (read-only)'))).toMatch(/Public Suffix List.*_psl\.halugraph\.cc/);
    const eight = flat(runbookSection('8. Cloudflare, DNS and certificates (the owner, in the Cloudflare dashboard)'));
    expect(eight).toMatch(/halugraph\.cc/);
    expect(eight).toMatch(/Always Online/);
    expect(eight).toMatch(/Browser Integrity Check/);
    expect(eight).toMatch(/Essentially Off/);
    expect(eight).toMatch(/Respect Existing Headers/);
    expect(eight).toMatch(/cookie/i);
    const nine = runbookSection('9. Apache');
    expect(nine).toContain('a2ensite halugraph-publish');
    expect(nine).toContain('origin-halugraph.cc.pem');
    const ten = flat(runbookSection('10. Verify'));
    expect(ten).toContain('curl -sI https://halugraph.cc/');
    expect(ten).toContain('curl -sI https://doctor.halugraph.cc/hlg-cache-probe.js');
    expect(ten).toMatch(/--resolve halugraph\.cc:443:/);
  });

  it('"Publishing on a running install" follows the order of §13.13, every root block marked, the access the host owner chose', () => {
    const section = runbookSection('Publishing on a running install');
    const text = flat(section);
    const order = [
      'release.sh',
      'df -h /var/lib/halugraph',
      'df -i /var/lib/halugraph',
      'Origin CA',
      'a2ensite halugraph-publish',
      'apache2ctl configtest',
      'proxied',
      'publish_domain: halugraph.cc',
      'systemctl restart halugraph-gateway.service',
      'halugraph-cloud doctor --no-probe',
      'curl -sI https://halugraph.cc/',
    ];
    let at = -1;
    for (const marker of order) {
      const i = text.indexOf(marker, at + 1);
      expect(i, `${marker} after the previous step`).toBeGreaterThan(at);
      at = i;
    }
    // every root step is the owner's call
    const blocks = runbookBlocks().filter((b) => b.section === 'Publishing on a running install' && /\bsudo\b/.test(b.body));
    expect(blocks.length).toBeGreaterThanOrEqual(4);
    for (const b of blocks) expect(b.before).toMatch(APPROVAL);
    // ornio's access (the host owner's decision of 2026-10-02) and, with access: acl, the ACL key
    expect(text).toContain('publishing: { access: everyone }');
    expect(text).toMatch(/publish: true/);
    expect(text).toMatch(/doctor.*publish-config.*warn/);
  });

  it('the emergency takedown: a Cloudflare WAF rule on the host, a2dissite, sites block', () => {
    const text = flat(runbookSection('Emergency takedown'));
    expect(text).toContain('http.host eq "<login>.halugraph.cc"');
    expect(text).toContain('a2dissite halugraph-publish');
    expect(text).toContain('sudo halugraph-cloud sites block <login>');
  });

  it('a rollback removes every key the older release does not know first — cloud.yaml and acl.yaml — and release.sh --rollback checks it', () => {
    const text = flat(read('README.md'));
    expect(text).toMatch(/Rollback.*publish_domain.*publishing.*project_templates/);
    expect(text).toMatch(/release\.sh --rollback.*doctor --no-probe --json --config \/etc\/halugraph\/cloud\.yaml/);
    // an ACL entry's publish key (access: acl's publish: true, or a publish: false opt-out) stops an older gateway too
    expect(text).toMatch(/Rollback.*acl\.yaml.*publish:/);
    expect(read('README.md')).toMatch(/^sudoedit \/etc\/halugraph\/acl\.yaml .*# .*publish:/m);
    // (brands) a release from before brands refuses brand:, and one that cannot use the pack is refused
    expect(text).toMatch(/\*\*Rollback\*\*.*remove `brand:`.*cannot use the brand pack/);
    expect(read('README.md')).toMatch(/^sudoedit \/etc\/halugraph\/cloud\.yaml .*# .*\bbrand\b/m);
    const spec = flat(specSection('13.13'));
    expect(spec).toMatch(/\*\*Rollback\*\* to a release without publishing:.*publish:.*acl\.yaml.*`acl` finding/);
    expect(spec).toMatch(/\*\*Upgrades and rollbacks\.\*\*.*acl\.yaml.*publish/);
    expect(flat(fs.readFileSync(path.join(REPO, 'DEPLOY.md'), 'utf8'))).toMatch(/\*\*Rollback\*\* to a release without publishing:.*publish:.*acl\.yaml/);
  });

  it('operating: the sites commands, disk and inodes; backups: sites/ is not backed up, how to copy it, users/ needed', () => {
    const operating = flat(runbookSection('Operating'));
    for (const c of ['sites list', 'sites unpublish', 'sites block', 'sites unblock', 'sites rebuild-index', 'df -i']) expect(operating, c).toContain(c);
    expect(operating).toMatch(/sites\/.*not backed up/);
    expect(operating).toMatch(/index\.json.*blocks\.json.*v\//);
    expect(operating).toMatch(/users\//);
  });

  describe('(featured, spec §13.16) the Featured page on the apex', () => {
    const deploy = () => flat(fs.readFileSync(path.join(REPO, 'DEPLOY.md'), 'utf8'));

    it('step 10 checks the apex (the literal kept: a 302, or with a pin the page), www. and a pinned picture; the doctor prose names the three outcomes and featured.json', () => {
      const ten = runbookSection('10. Verify');
      expect(ten).toContain('curl -sI https://halugraph.cc/ |');
      expect(flat(ten)).toMatch(/curl -sI https:\/\/halugraph\.cc\/ .*# 302 to https:\/\/halugraph\.com\/ while nothing is featured; with a pin: 200 text\/html, cache-control: no-cache, clear-site-data, no set-cookie/);
      expect(flat(ten)).toMatch(/curl -sI https:\/\/www\.halugraph\.cc\/ .*# 302 to https:\/\/halugraph\.com\/, always/);
      expect(flat(ten)).toMatch(/curl -sI https:\/\/halugraph\.cc\/_\/featured\/<hash>\.png .*# with a pinned picture: 200 image\/png, cdn-cache-control: no-store/);
      const doctorProse = flat(ten);
      expect(doctorProse).toContain('`e2e-publish-apex` the apex (302, the Featured page, or 503) and `www.`\'s 302');
      expect(doctorProse).toMatch(/`sites-dir` .*`featured\.json`/);
    });

    it('step 8 and "Publishing on a running install": www. redirects, the apex redirects until a work is featured', () => {
      const eight = flat(runbookSection('8. Cloudflare, DNS and certificates (the owner, in the Cloudflare dashboard)'));
      expect(eight).toContain('www. redirects; the apex redirects until a work is featured');
      expect(eight).not.toContain('the apex and `www.` redirect');
      const running = flat(runbookSection('Publishing on a running install'));
      expect(running).toMatch(/curl -sI https:\/\/halugraph\.cc\/ .*# 302 to https:\/\/halugraph\.com\/ while nothing is featured; with a pin: 200 text\/html/);
    });

    it('the manual checklist has the Featured works item: pin, layout, one live work, controls, approval, the owner\'s side, unpins, inside the frame, the last unpin', () => {
      const text = read('README.md');
      const lists = [...text.matchAll(/\*\*(?:Manual checklist|Checklist)\*\*[^\n]*\n\n((?:- \[ \][^\n]*\n(?: {6}[^\n]*\n)*)+)/g)].map((m) => m[1]);
      const items = lists[0].split(/\n(?=- \[ \])/).map(flat);
      const featured = items.filter((i) => i.startsWith('- [ ] *(featured)*'));
      expect(featured.map((i) => i.slice(0, 40))).toHaveLength(9);
      const all = featured.join(' ');
      for (const word of ['**Pin.**', '**Layout.**', '**One live work.**', '**Controls.**', '**Approval.**', "**The owner's side.**", '**Unpins.**', '**Inside the frame.**', '**The last unpin.**']) expect(all, word).toContain(word);
      for (const s of ['reduced motion', 'More works ↓', '**Approve**', '**Awaiting review at halugraph.cc**', '**Featured at halugraph.cc**', "**Don't feature my works**", '`featured-unpin`', 'curl -sI https://halugraph.cc/']) expect(all, s).toContain(s);
    });

    it('the emergency takedown reaches the apex: unpin first, or also block http.host eq "halugraph.cc"; never a cache exception for the apex or /_/featured/', () => {
      const take = flat(runbookSection('Emergency takedown'));
      expect(take).toContain('sudo halugraph-cloud sites unpin <login> <slug>');
      expect(take).toContain('http.host eq "halugraph.cc"');
      expect(take).toMatch(/A featured work stays on the apex/);
      expect(take).toContain('Never add a Cloudflare cache exception for `halugraph.cc` or `/_/featured/`');
      // the spec says the same (§13.16 Emergency takedown, §13.13 Access and takedown)
      const spec = flat(specSection('13.16'));
      expect(spec).toMatch(/\*\*Emergency takedown of a featured work\.\*\* .*Unpin it first.*also block `http\.host eq "<d>"`/);
      expect(spec).toMatch(/Never add a cache exception for the apex or\s+`\/_\/featured\/`/);
      // nowhere a cache exception for them: a sentence that names /_/featured/ with an exception says never / no
      for (const [name, doc] of [['runbook', read('README.md')], ['DEPLOY.md', fs.readFileSync(path.join(REPO, 'DEPLOY.md'), 'utf8')]] as const) {
        const sentences = flat(doc).split(/(?<=[.:;])\s+(?=[A-Z*(`])/);
        const naming = sentences.filter((t) => /\/_\/featured\//.test(t) && /exception/i.test(t));
        expect(naming.length, name).toBeGreaterThan(0);
        for (const t of naming) expect(t, name).toMatch(/\b(never|no)\b/i);
      }
    });

    it('rollback: featured.json and the artist fields are left as they are; publishing.max_featured goes first (the word order kept)', () => {
      const text = flat(read('README.md'));
      expect(text).toMatch(/Rollback.*publish_domain.*publishing.*project_templates/);
      expect(text).toMatch(/`featured\.json` and the profiles' artist fields are left as they are: an older gateway ignores them, and the apex is a 302 again/);
      expect(text).toMatch(/A `publishing\.max_featured` line must be removed first, like `project_templates`/);
    });

    it('operating: the Featured works card and sites featured | pin | unpin; backups copy featured.json with index.json and blocks.json; an older copy can list pins removed since', () => {
      const operating = flat(runbookSection('Operating'));
      // (a table cell: the pipes inside the code are escaped, as in the other rows)
      expect(operating).toMatch(/\| Featured works \| the admin page's \*\*Featured works\*\* card; `sudo halugraph-cloud sites featured \\\| pin \\\| unpin`/);
      expect(operating).toMatch(/index\.json.*blocks\.json.*featured\.json.*v\//);
      expect(operating).toMatch(/a restored older `featured\.json` can list pins removed since; the sweep removes those of blocked, opted-out or unpublished works, and republished ones wait for \*\*Approve\*\*/);
    });

    it('what to measure: the runbook names §13.12\'s (featured) rows', () => {
      const text = flat(read('README.md'));
      expect(text).toMatch(/\*\*What to measure\*\* \(spec §13\.12's \*\(featured\)\* rows/);
      for (const fact of ['time to the hero', '12 pins', 'ten times', 'silent', 'focus', 'iPhone Safari', '`history.back()`', "Safari frames the user host's 404 page", 'link previews', '50 pins', '4 MiB']) expect(text, fact).toContain(fact);
    });

    it('DEPLOY.md: the key, the doctor wording, the Featured works card and the takedowns, no vhost / unit / Cloudflare / DNS change, the emergency takedown reaches the apex', () => {
      const d = deploy();
      expect(d).toContain('`publishing.max_featured` (optional; default 50; 0 turns the apex page off and keeps the pins; a gateway older than this release refuses the key)');
      expect(d).toContain('`e2e-publish-apex` accepts the 302, the Featured page or a 503 warning, and checks `www.`\'s 302');
      expect(d).toContain('no vhost, systemd unit, Cloudflare or DNS change');
      expect(d).toMatch(/\*\*Featured works\*\* card \(\*\*Approve\*\* after a republish\)/);
      expect(d).toMatch(/unpublish, block, quarantine, retire and the owner's opt-out unpin at once; ACL and access changes unpin after 10 minutes/);
      expect(d).toContain('`halugraph-cloud sites featured | pin | unpin`');
      expect(d).toMatch(/\*\*Emergency takedown\*\*.*a featured work: unpin it too, or also block `http\.host eq "halugraph\.cc"`/);
      expect(d).toMatch(/§13\.16 the Featured page on the publish domain's apex/);
      // the publishing rollback sentence is unchanged (the test above matches it)
      expect(d).toMatch(/\*\*Rollback\*\* to a release without publishing:.*publish:.*acl\.yaml/);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// (halugraph AI, spec §13.17) the runbook's section "halugraph AI", DEPLOY.md and the spec's rollout facts
// ---------------------------------------------------------------------------------------------------------------

describe('(halugraph AI, spec §13.17) the runbook\'s "halugraph AI", DEPLOY.md and the spec', () => {
  const flat = (t: string) => t.replace(/\s+/g, ' ');
  const section = () => runbookSection('halugraph AI');
  const blocks = () => runbookBlocks().filter((b) => b.section === 'halugraph AI');

  it("doctor's fixes name the runbook step that holds their commands (the user, the tmpfiles snippet, the .new + mv block, the unit)", () => {
    const doctor = fs.readFileSync(path.join(REPO, 'src', 'cloud', 'doctor.ts'), 'utf8');
    const named = [...new Set([...doctor.matchAll(/README\.md "halugraph AI", step (\d+)/g)].map((m) => Number(m[1])))];
    expect(named.length).toBeGreaterThan(0);
    const text = section();
    for (const n of named) {
      const start = text.indexOf(`**${n}. `);
      expect(start, `step ${n}`).toBeGreaterThanOrEqual(0);
      const next = text.indexOf(`**${n + 1}. `, start);
      const step = text.slice(start, next < 0 ? undefined : next);
      for (const cmd of ['useradd', 'systemd-tmpfiles --create', 'gemini-api-key.new', 'halugraph-ai.service /etc/systemd/system/halugraph-ai.service']) expect(step, `step ${n}: ${cmd}`).toContain(cmd);
    }
  });

  it('installs the user, the tmpfiles snippet, the credential and the unit at their exact paths; every root block is marked', () => {
    const body = blocks()
      .map((b) => b.body)
      .join('\n');
    for (const line of [
      'sudo useradd --system --user-group --home-dir /var/lib/halugraph-ai --no-create-home --shell /usr/sbin/nologin halugraph-ai',
      'sudo usermod -aG halugraph-ai halugraph',
      'sudo install -m 0644 /opt/halugraph/current/deploy/ornio/tmpfiles/halugraph.conf /etc/tmpfiles.d/halugraph.conf',
      'sudo systemd-tmpfiles --create /etc/tmpfiles.d/halugraph.conf',
      'sudo install -m 0644 /opt/halugraph/current/deploy/ornio/systemd/halugraph-ai.service /etc/systemd/system/halugraph-ai.service',
      'sudo install -m 0644 /opt/halugraph/current/deploy/ornio/systemd/halugraph-wsd.service /etc/systemd/system/halugraph-wsd.service',
      'sudo chmod 0400 /etc/halugraph/credentials/gemini-api-key.new',
      'sudo mv /etc/halugraph/credentials/gemini-api-key.new /etc/halugraph/credentials/gemini-api-key',
    ]) {
      expect(body, line).toContain(line);
    }
    // the release's wsd unit (its comment names wsd's modes now) goes in with the broker's, right after it, before
    // the daemon-reload of step 5 (release.sh would otherwise flag it as changed at every release)
    const lines = body.split('\n').map((l) => l.trim());
    const aiUnit = lines.indexOf('sudo install -m 0644 /opt/halugraph/current/deploy/ornio/systemd/halugraph-ai.service /etc/systemd/system/halugraph-ai.service');
    expect(lines[aiUnit + 1]).toBe('sudo install -m 0644 /opt/halugraph/current/deploy/ornio/systemd/halugraph-wsd.service /etc/systemd/system/halugraph-wsd.service');
    expect(aiUnit + 1).toBeLessThan(lines.indexOf('sudo systemctl daemon-reload'));
    // the key: pasted by the owner on stdin into a root file made under umask 077 — never an argument, never echoed
    expect(body).toMatch(/^sudo sh -c 'umask 077; cat > \/etc\/halugraph\/credentials\/gemini-api-key\.new'/m);
    expect(body).not.toMatch(/echo [^|\n]*gemini-api-key/);
    expect(body).not.toMatch(/AIza/);
    const rootBlocks = blocks().filter((b) => /^\s*sudo\s/m.test(b.body));
    expect(rootBlocks.length).toBeGreaterThanOrEqual(4);
    for (const b of rootBlocks) expect(b.before, b.body.slice(0, 120)).toMatch(APPROVAL);
    // the files table at the top: where each goes
    const table = read('README.md')
      .split('\n')
      .filter((l) => l.startsWith('| `'));
    expect(table.find((l) => l.startsWith('| `systemd/halugraph-ai.service`'))).toContain('/etc/systemd/system/');
    expect(table.find((l) => l.startsWith('| `tmpfiles/halugraph.conf`'))).toContain('/etc/tmpfiles.d/halugraph.conf');
  });

  it('runs doctor before any restart, then enables the broker and restarts the gateway (its new group), then doctor again', () => {
    const turnOn = blocks().find((b) => b.body.includes('sudo systemctl enable --now halugraph-ai.service'));
    expect(turnOn, 'the block that turns it on').toBeDefined();
    const lines = turnOn!.body
      .split('\n')
      .map((l) => l.replace(/\s+#.*$/, '').trim())
      .filter(Boolean);
    const at = (l: string) => lines.indexOf(l);
    expect(at('sudo halugraph-cloud doctor --no-probe')).toBe(0);
    expect(at('sudo systemctl daemon-reload')).toBeGreaterThan(0);
    expect(at('sudo systemctl enable --now halugraph-ai.service')).toBeGreaterThan(at('sudo systemctl daemon-reload'));
    expect(at('sudo systemctl restart halugraph-gateway.service')).toBeGreaterThan(at('sudo systemctl enable --now halugraph-ai.service'));
    expect(lines.lastIndexOf('sudo halugraph-cloud doctor --no-probe')).toBe(lines.length - 1);
    // the ai: block is added before that doctor (with sudoedit), and the rotation runs doctor before its restart too
    const text = section();
    expect(text.indexOf('sudoedit /etc/halugraph/cloud.yaml')).toBeGreaterThan(0);
    expect(text.indexOf('sudoedit /etc/halugraph/cloud.yaml')).toBeLessThan(text.indexOf('sudo systemctl enable --now halugraph-ai.service'));
    const rotate = flat(text.slice(text.indexOf('Rotating the key')));
    expect(rotate.indexOf('sudo halugraph-cloud doctor --no-probe')).toBeGreaterThan(0);
    expect(rotate.indexOf('sudo halugraph-cloud doctor --no-probe')).toBeLessThan(rotate.indexOf('sudo systemctl restart halugraph-ai'));
  });

  it("the owner's steps at Google: the tiers against $25 a day, the backstops, the IPv6 check and the key's /64, the prices", () => {
    const text = flat(section());
    expect(text).toMatch(/25 × 31 = \$775/);
    expect(text).toMatch(/Tier 1 pauses the whole billing account at \*\*\$250 a month\*\*/);
    expect(text).toMatch(/Tier 2 at \*\*\$2,000\*\*/);
    // what fits Tier 1
    expect(text).toMatch(/`daily_usd_total: 8` \(8 × 31 = \$248\)/);
    expect(text).toMatch(/\$10 per 10 minutes/);
    expect(text).toMatch(/monthly spend cap/);
    expect(text).toMatch(/daily request quota of 5 000[^.]*each/);
    expect(text).toMatch(/budget alerts/);
    // whether the host has IPv6: the owner looks before turning it on, and sets ipv4 when it prints nothing
    expect(text).toContain('ip -6 route show default');
    expect(text).toMatch(/prints nothing[^.]*`upstream_ip: ipv4`/);
    // the key: the /64 network, never the one address (temporary addresses rotate)
    expect(text).toMatch(/IP addresses → the \*\*\/64 network\*\*/);
    expect(text).toMatch(/temporary IPv6 addresses[^.]*change/);
    // the prices with their source and the day they were read
    expect(text).toMatch(/https:\/\/aistudio\.google\.com\/docs\/pricing[^.]*read 2026-12-30/);
    expect(text).not.toContain('ai.google.dev');
    for (const m of read('cloud.yaml').matchAll(/^ {4}- (\{ model: gemini-[^,]*, from:[^}]*\})/gm)) expect(text, m[1]).toContain(`\`${m[1]}\``);
    // the key is the owner's alone, and the first trial with it is the owner's
    expect(text).toMatch(/The key is the owner's alone/);
  });

  it('from one model to two on a running site: preflight on a copy that keeps the old model, prices, doctor, broker then gateway, a look, the old model out, the way back', () => {
    const all = blocks();
    const text = section();
    const from = text.indexOf('**From one model to two on a running site.**');
    expect(from).toBeGreaterThan(0);
    const part = text.slice(from, text.indexOf('**Rotating the key**'));
    const lines = codeBlocks(part, 'sh')
      .join('')
      .split('\n')
      .map((l) => l.replace(/\s+#.*$/, '').trim())
      .filter(Boolean);
    const NEW = '/root/cloud-new-models.yaml';
    const LIVE = '/etc/halugraph/cloud.yaml';
    const install = (file: string) => `sudo install -o root -g halugraph -m 0640 ${file} ${LIVE}`;
    const RESTARTS = ['sudo systemctl restart halugraph-ai.service', 'sudo systemctl restart halugraph-gateway.service', 'sudo halugraph-cloud doctor --no-probe'];
    expect(lines).toEqual([
      `sudo install -m 0600 ${LIVE} ${NEW}`,
      `sudoedit ${NEW}`,
      `sudo halugraph-cloud ai preflight --key-file /etc/halugraph/credentials/gemini-api-key --config ${NEW}`,
      `sudo halugraph-cloud doctor --no-probe --config ${NEW}`,
      `sudo diff ${LIVE} ${NEW}`,
      // once: a second run must not put the changed file in the original's place
      `sudo test -e ${LIVE}.before-models || sudo cp -p ${LIVE} ${LIVE}.before-models`,
      install(NEW),
      ...RESTARTS,
      "journalctl -u halugraph-ai --since today | grep 'ai: '",
      'sudo halugraph-cloud ai usage',
      `sudo install -m 0600 ${LIVE} ${NEW}`,
      `sudoedit ${NEW}`,
      `sudo halugraph-cloud doctor --no-probe --config ${NEW}`,
      `sudo diff ${LIVE} ${NEW}`,
      install(NEW),
      ...RESTARTS,
      `sudo halugraph-cloud doctor --no-probe --config ${LIVE}.before-models`,
      install(`${LIVE}.before-models`),
      ...RESTARTS,
      `sudo rm ${LIVE}.before-models`,
    ]);
    // pasted as they stand: no placeholder, which a shell reads as a redirection
    for (const l of lines) expect(l).not.toMatch(/<[a-z]/);
    // the list of the copy: the shipped one and the old model last, said before anything is installed; doctor passes with both its price lines
    const shipped = read('cloud.yaml').replace('Iv23…', 'Iv23liAbCdEf0123456789');
    const [list] = codeBlocks(part, 'yaml');
    expect(part.indexOf('gemini-3.8-flash')).toBeLessThan(part.indexOf(`${LIVE}.before-models`));
    const old = [['2026-09-02', '0.75, output: 3.75, cached_input: 0.075'], ['2027-01-01', '1.50, output: 7.50, cached_input: 0.15']].map(([day, usd]) => `    - { model: gemini-3.8-flash, from: ${day}, input: ${usd} }\n`);
    const copy = (prices: string[]) =>
      parseCloudConfig(shipped.replace(/^ {2}models:.*\n(?: {4}- .*\n)+/m, () => list).replace(/^ {2}prices:.*\n(?: +#.*\n)*/m, (m) => m + prices.join('')), { version: '0.1.0' }).ai!;
    expect(copy(old).models).toEqual([...parseCloudConfig(shipped, { version: '0.1.0' }).ai!.models!, { model: 'gemini-3.8-flash', thinking: 'medium' }]);
    for (const day of ['2026-12-31', '2027-01-01', '2027-01-12']) expect(aiConfigFinding(copy(old), { now: Date.parse(`${day}T12:00:00Z`), runtime: 'runc' }), day).toMatchObject({ status: 'pass' });
    const factors = (day: string) => meModels(copy(old), day)!.map((m) => m.costFactor);
    expect([factors('2026-12-31'), factors('2027-01-01')]).toEqual([[2, 5.3, 1], [1, 2.7, 1]]);
    expect(flat(part)).toMatch(/until 2026-12-31[^.]*Gemini 3\.8 Flash.*"about 2×".*"about 5\.3×".*From 2027-01-01 it is 1 and 2\.7/);
    // each block needs the owner's yes, and the preflight is the owner's to run
    for (const b of all.filter((x) => x.body.includes('cloud-new-models') || x.body.includes('before-models'))) expect(b.before, b.body.slice(0, 80)).toMatch(APPROVAL);
    const words = flat(part);
    expect(words).toMatch(/Only the owner runs the preflight/);
    for (const verdict of ['`pass`', 'requires ids', 'inconclusive']) expect(words, verdict).toContain(verdict);
    expect(words).toMatch(/Restart workspace/);
    expect(words).toMatch(/\*Back to one model\.\* \*\*This interrupts people:\*\*/);
  });

  it('a rollback to a release that knows one model only: models:, note, cache_write and the two new levels go first', () => {
    const text = flat(section());
    expect(text).toMatch(/\*\*Rollback\*\* to a release from before 0\.1\.0-f748f3d[^.]*`models:`[^.]*`cache_write`/);
    const deploy = flat(fs.readFileSync(path.join(REPO, 'DEPLOY.md'), 'utf8'));
    expect(deploy).toMatch(/before 0\.1\.0-f748f3d[^.]*`models:`[^.]*`cache_write`/);
    expect(flat(specSection('13.17'))).toMatch(/\*\*Upgrades and rollbacks\.\*\*.*`models:`.*`cache_write`/);
  });

  it('turning it off, a damaged usage file, the facts to measure, and the rollback', () => {
    const text = flat(section());
    expect(text).toContain('daily_usd_per_user: 0');
    expect(text).toContain('sudo systemctl disable --now halugraph-ai');
    expect(text).toContain('sudo shred -u /etc/halugraph/credentials/gemini-api-key');
    expect(text).toContain('sudo halugraph-cloud ai usage --day <today>');
    expect(text).toContain('sudo rm /var/lib/halugraph-ai/usage-<today>.json');
    expect(text).toContain('ai-usage-reset');
    for (const fact of ['grep gemini.sock /proc/net/unix', 'getent ahostsv6 generativelanguage.googleapis.com', "require('net').connect('/run/halugraph/ai/gemini.sock')"]) {
      expect(text, fact).toContain(fact);
    }
    expect(text).toMatch(/[Cc]ompare[^.]*over a whole week[^.]*Pacific/);
    // a rollback: the broker stopped and disabled, ai: and ai_daily_usd removed first; release.sh refuses otherwise
    expect(text).toMatch(/stop and disable `halugraph-ai\.service`[^.]*`ai:`[^.]*`ai_daily_usd`/);
    expect(text).toMatch(/`release\.sh --rollback` refuses/);
    // step 7's rollback paragraph says the same
    expect(flat(read('README.md'))).toMatch(/\*\*Rollback\*\* \(the previous release.*halugraph AI.*halugraph-ai\.service.*ai_daily_usd/);
  });

  it("DEPLOY.md: a bullet after Published sites — release first, the owner's Google steps, the host's pieces, off, prices, rollback, no new dependency", () => {
    const d = flat(fs.readFileSync(path.join(REPO, 'DEPLOY.md'), 'utf8'));
    const at = d.indexOf('* **halugraph AI**');
    expect(at).toBeGreaterThan(d.indexOf('* **Published sites**'));
    const bullet = d.slice(at, d.indexOf('* **The workspace image**'));
    for (const s of ['runbook "halugraph AI"', 'release first', 'halugraph-ai.service', '/etc/tmpfiles.d/halugraph.conf', '/etc/halugraph/credentials/gemini-api-key', 'daily_usd_per_user: 0', 'ai_daily_usd', 'generativelanguage.googleapis.com:443', '$250 a month', '$2,000', 'daily_usd_total: 25', 'Tier 1', '/64', 'https://aistudio.google.com/docs/pricing', 'gemini-helium', 'gemini-4-carbon', 'ai preflight']) {
      expect(bullet, s).toContain(s);
    }
    // it is on at halugraph.com: no text says that it is still off
    expect(bullet).not.toMatch(/not turned on yet/i);
    expect(d).not.toMatch(/Halugraph AI/);
  });

  it('spec §13.12 lists what to measure for halugraph AI, §13.10 its audit events, Appendix A.5 its codes', () => {
    const facts = flat(specSection('13.12'));
    for (const f of ['halugraph AI', '/proc/net/unix', 'getent ahostsv6', 'systemctl is-active halugraph-ai', 'ProtectSystem=strict', 'Requests ending with a model turn', '2240', 'store: false', 'what a cache write bills', 'picture beside a function response']) {
      expect(facts, f).toContain(f);
    }
    // the threat row "another account on the host connects to a workspace's socket" is measured too, in the
    // runbook's step 6 as in §13.12
    expect(facts).toMatch(/sudo -u www-data node -e .*\/run\/halugraph-wsd\/ws\/<n>\/ai\/gemini\.sock.* prints `EACCES`/);
    const step6 = blocks().map((b) => b.body).join('\n');
    expect(step6).toContain(`for u in www-data halugraph; do sudo -u "$u" node -e "require('net').connect('/run/halugraph-wsd/ws/<n>/ai/gemini.sock')`);
    const audit = flat(specSection('13.10'));
    for (const e of ['ai-budget-used-up', 'ai-usage', 'ai-refused', 'ai-upstream-failed', 'ai-usage-reset']) expect(audit, e).toContain(`\`${e}\``);
    const a5 = SPEC.slice(SPEC.indexOf('### A.5 Cloud refusals'));
    // one row per refusal code (the ErrorInfo reasons `cloud-ai-<code>`), and no row that is not one
    const rows = [...a5.matchAll(/^\| `cloud-ai-([a-z-]+)` \|/gm)].map((m) => m[1]);
    expect([...rows].sort()).toEqual([...AI_REFUSAL_CODES].sort());
    expect(SPEC).not.toMatch(/Halugraph AI/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The network caps (spec §13.4 Network speed): the uplink on the workspace container's own eth0, no IFB
// ---------------------------------------------------------------------------------------------------------------

/** The bundle literal of a release that caps the uplink through an IFB (built here, so a grep of the product finds none). */
const IFB_BUNDLE_MARK = ['hlg', 'up'].join('');

describe('the network caps in the docs (spec §13.4)', () => {
  const flat = (t: string) => t.replace(/\s+/g, ' ');
  const deployMd = () => fs.readFileSync(path.join(REPO, 'DEPLOY.md'), 'utf8');
  const wsdReadme = () => fs.readFileSync(path.join(REPO, 'src', 'cloud', 'wsd', 'README.md'), 'utf8');
  /** `text` from `from` up to `to` (both must be there, in that order). */
  const between = (text: string, from: string, to: string) => {
    const a = text.indexOf(from);
    expect(a, from).toBeGreaterThanOrEqual(0);
    const b = text.indexOf(to, a + from.length);
    expect(b, to).toBeGreaterThan(a);
    return text.slice(a, b);
  };
  /** A block's commands, one per line, without their trailing comments. */
  const commands = (body: string) =>
    body
      .split('\n')
      .map((l) => l.replace(/\s+#.*$/, '').trim())
      .filter(Boolean);

  it('every modules line — the runbook\'s two and spec §13.12\'s — lists exactly NET_MODULES (no IFB, ingress or mirred)', () => {
    expect([...NET_MODULES]).toEqual(['sch_htb', 'sch_fq_codel', 'cls_u32']);
    const lines = (text: string) => [...text.matchAll(/for m in (.+?); do modprobe -n/g)].map((m) => m[1]);
    expect(lines(read('README.md'))).toEqual([NET_MODULES.join(' '), NET_MODULES.join(' ')]);
    expect(lines(SPEC)).toEqual([NET_MODULES.join(' ')]);
    expect(lines(specSection('13.12'))).toEqual([NET_MODULES.join(' ')]);
  });

  it('the runbook\'s own-user module checks also run nsenter --version and read accept_source_route (step 0 and the running install)', () => {
    const blocks = runbookBlocks().filter((b) => /for m in .+; do modprobe -n/.test(b.body));
    expect(blocks.map((b) => b.section)).toEqual(['0. Preflight (read-only)', 'Network limits and blocked names on a running install']);
    for (const b of blocks) {
      expect(b.body, b.section).not.toMatch(/\bsudo\b/);
      expect(b.body, b.section).toMatch(/^nsenter --version(\s|$)/m);
      expect(b.body, b.section).toMatch(/^sysctl net\.ipv4\.conf\.all\.accept_source_route(\s|$)/m);
    }
    // the preflight's prose says what to expect from them
    expect(flat(runbookSection('0. Preflight (read-only)'))).toMatch(/`nsenter` printing its util-linux version, `accept_source_route = 0`/);
  });

  it('no doc names the IFB method any more; hlgup only where the rollback names its check (next to cloud.mjs)', () => {
    const forbidden = [['act', 'mirred'].join('_'), ['sch', 'ingress'].join('_'), ['type', 'ifb'].join(' ')];
    const docs: [string, string][] = [
      ['deploy/ornio/README.md', read('README.md')],
      ['DEPLOY.md', deployMd()],
      ['docs/spec.md', SPEC],
      ['src/cloud/wsd/README.md', wsdReadme()],
      ['deploy/ornio/cloud.yaml', read('cloud.yaml')],
    ];
    for (const [name, text] of docs) for (const f of forbidden) expect(text.includes(f), `${name} names ${f}`).toBe(false);
    for (const [name, text] of docs) {
      const at = [...text.matchAll(new RegExp(IFB_BUNDLE_MARK, 'g'))].map((m) => m.index!);
      if (name === 'src/cloud/wsd/README.md' || name === 'deploy/ornio/cloud.yaml') {
        expect(at, name).toEqual([]);
        continue;
      }
      // the runbook's step 7, DEPLOY.md's rollback bullet and spec §13.9 name the check
      expect(at.length, name).toBeGreaterThan(0);
      for (const i of at) {
        const near = text.slice(Math.max(0, i - 120), i + IFB_BUNDLE_MARK.length + 120);
        expect(near, `${name} at ${i}`).toContain('cloud.mjs');
      }
    }
  });

  it('step 10 reads both trees by hand: the bridge with tc, the container\'s eth0 through nsenter and its SandboxKey', () => {
    const block = runbookBlocks().find((b) => b.section === '10. Verify' && b.body.includes('sudo halugraph-cloud doctor\n'));
    expect(block, 'step 10\'s root block').toBeDefined();
    expect(block!.before).toMatch(APPROVAL);
    expect(block!.body).toContain('tc -s qdisc show dev hlg<n>');
    expect(block!.body).toContain('{{.NetworkSettings.SandboxKey}}');
    expect(block!.body).toContain('tc -s qdisc show dev eth0');
    expect(block!.body).toMatch(/^sudo nsenter --net="\$\(sudo docker inspect -f '\{\{\.NetworkSettings\.SandboxKey\}\}' hlg-ws-<n>\)" tc -s qdisc show dev eth0/m);
  });

  it('the rollback passages say that a release which caps the uplink through an IFB needs net_up_mbit removed first (no release pinned), and that an ACL release.sh cannot read refuses too', () => {
    // release.sh's check_target_uplink fails closed on an ACL it cannot read (the release.sh cases below)
    const ACL_UNREADABLE = 'an ACL it cannot read refuses too';
    const runbook = read('README.md');
    // the runbook's step 7: its prose (and the grep that recognises such a release), and its sudoedit comments
    const step7 = runbookSection('7. The first release (and every later one)');
    const prose = flat(between(step7, '**Rollback** (the previous release', '```sh'));
    for (const s of ['net_up_mbit', 'through an IFB', `grep -c ${IFB_BUNDLE_MARK}`, ACL_UNREADABLE]) expect(prose, `step 7: ${s}`).toContain(s);
    expect(prose).toMatch(/`release\.sh --rollback` refuses one while `net_up_mbit` is set/);
    const edits = runbook.split('\n').filter((l) => /^sudoedit \/etc\/halugraph\/(cloud|acl)\.yaml +# only to/.test(l));
    expect(edits).toHaveLength(2);
    for (const l of edits) expect(l).toContain('net_up_mbit');
    // the runbook's network section (its last paragraph)
    const section = runbookSection('Network limits and blocked names on a running install');
    const network = flat(section.slice(section.indexOf('**Rollback** to a release without these keys')));
    expect(network).toMatch(/^\*\*Rollback\*\* to a release without these keys/);
    for (const s of ['net_up_mbit', 'through an IFB']) expect(network, `network section: ${s}`).toContain(s);
    // DEPLOY.md's rollback bullet of the network limits
    const bullet = flat(between(deployMd(), '* Rollback to a release without them', '\n* '));
    for (const s of ['net_up_mbit', 'through an IFB', `grep -c ${IFB_BUNDLE_MARK}`, ACL_UNREADABLE]) expect(bullet, `DEPLOY.md: ${s}`).toContain(s);
    // spec §13.9 "More configuration rules"
    const s139 = specSection('13.9');
    const rules = flat(s139.slice(s139.indexOf('* **More configuration rules.**')).split('\n\n')[0]);
    expect(rules).toMatch(/^\* \*\*More configuration rules\.\*\*/);
    for (const s of ['net_up_mbit', 'through an IFB', 'release.sh --rollback', ACL_UNREADABLE]) expect(rules, `spec §13.9: ${s}`).toContain(s);
  });

  it('spec §13.4 Network speed: the uplink inside the container\'s namespace, runc only, the host settings it depends on; §13.1 lists nsenter', () => {
    const speed = flat(between(specSection('13.4'), '* **Network speed**', '* **Admission**'));
    expect(speed).toContain('nsenter --net=<SandboxKey> tc qdisc add dev eth0 root handle 1: htb default 20');
    expect(speed).toContain('docker.runtime: runc');
    expect(speed).toContain('accept_source_route');
    expect(speed).toContain("on the host's loopback");
    expect(speed).toContain('`sch_htb`, `sch_fq_codel`, `cls_u32`');
    expect(flat(specSection('13.1'))).toMatch(/`resize2fs`, `iptables`, `tc`, `ip` and `nsenter` with fixed argv \(no shell\)/);
    // the docker run block's command is absolute (spec §13.4: the image's PATH starts with the user's ~/.local/bin)
    expect(specSection('13.4')).toContain('halugraph-workspace:<version> /usr/local/bin/node /opt/halugraph/bin/halugraph-cloud.js workspace --listen 0.0.0.0:7070');
  });

  it('the runbook\'s "The uplink cap": doctor, the edit, doctor, both units restarted, a test start, the journal, doctor, the class by hand — and its undo', () => {
    const section = runbookSection('Network limits and blocked names on a running install');
    const part = between(section, '**The uplink cap**', '**Rollback**');
    const blocks = codeBlocks(part, 'sh');
    expect(blocks).toHaveLength(2);
    const [rollout, undo] = blocks.map(commands);
    expect(rollout).toHaveLength(8);
    expect(rollout[0]).toBe('sudo halugraph-cloud doctor');
    expect(rollout[1]).toBe('sudoedit /etc/halugraph/cloud.yaml');
    expect(rollout[2]).toBe('sudo halugraph-cloud doctor --no-probe');
    expect(rollout[3]).toBe('sudo systemctl restart halugraph-wsd.service halugraph-gateway.service');
    expect(rollout[4]).toMatch(/^sudo halugraph-cloud workspaces stop /);
    expect(rollout[5]).toContain('journalctl -u halugraph-wsd');
    expect(rollout[6]).toBe('sudo halugraph-cloud doctor --no-probe');
    expect(rollout[7]).toContain('tc -s class show dev eth0');
    expect(rollout[7]).toMatch(/^sudo nsenter --net=/);
    expect(undo).toEqual(['sudoedit /etc/halugraph/cloud.yaml', 'sudo halugraph-cloud doctor --no-probe', 'sudo systemctl restart halugraph-wsd.service halugraph-gateway.service']);
    // each block is the owner's call, the undo named as such
    const undoAt = part.indexOf('**Undo**');
    expect(undoAt).toBeGreaterThan(part.indexOf('```sh'));
    expect(part.slice(0, part.indexOf('```sh'))).toMatch(APPROVAL);
    expect(part.slice(undoAt, part.lastIndexOf('```sh'))).toMatch(APPROVAL);
    // release first; the owner's call to move running workspaces at once
    const text = flat(part);
    expect(text).toContain('**Release first.**');
    expect(text).toContain('workspaces stop --outdated --grace 10m');
    expect(text).toMatch(/Restart both/);
  });

  it('the uplink cap\'s journal check greps only failures: never the restart\'s own stopping lines, every other line wsd logs about the caps', () => {
    const section = runbookSection('Network limits and blocked names on a running install');
    const [rollout] = codeBlocks(between(section, '**The uplink cap**', '**Rollback**'), 'sh').map(commands);
    const journal = rollout.find((l) => l.includes('journalctl -u halugraph-wsd'));
    expect(journal).toBeDefined();
    const m = /\| grep -E '([^']+)'$/.exec(journal!);
    expect(m, journal).not.toBeNull();
    const failure = new RegExp(m![1]);
    // wsd's log lines about the caps (the templates of core.ts and server.ts that name them)
    const src = ['core.ts', 'server.ts'].map((f) => fs.readFileSync(path.join(REPO, 'src', 'cloud', 'wsd', f), 'utf8')).join('\n');
    const fill = (t: string, v: string) => t.replace(/\$\{[^}]*\}/g, v);
    const templates = [...src.matchAll(/\blog\(\s*(`(?:[^`\\]|\\.)*`|'(?:[^'\\]|\\.)*')/g)]
      .map((x) => x[1].slice(1, -1))
      .filter((t) => /network limits|uplink|net-limits/.test(fill(t, '')));
    // a graceful stop's own lines (wsd lets a start or a round finish): the restart in the same block prints them —
    // also with what a drain names in them (`draining`)
    const stopping = templates.filter((t) => t.startsWith('wsd: stopping: ') && !t.includes('still under way'));
    expect(stopping.map((t) => fill(t, '…').slice(0, 30))).toEqual(['wsd: stopping: the workspace s', 'wsd: stopping: waiting for … t']);
    for (const t of stopping) {
      for (const v of ['7', '1 workspace start(s)', 'the network limits round', '1 workspace start(s) and the network limits round']) expect(failure.test(fill(t, v)), fill(t, v)).toBe(false);
    }
    // everything else is a failure the owner must see: a reinstall, a stop, a hidden workspace, a drain cut short …
    const failures = templates.filter((t) => !stopping.includes(t));
    expect(failures.length).toBeGreaterThanOrEqual(12);
    for (const t of failures) expect(failure.test(fill(t, '7')), fill(t, '7')).toBe(true);
  });

  it('DEPLOY.md, the wsd README, src/cloud/README.md and docs/user describe the uplink on the container\'s eth0', () => {
    const d = flat(deployMd());
    expect(d).toContain(`\`${NET_MODULES.join(' ')}\``);
    expect(d).toMatch(/ornio: \*\*100\*\* down and \*\*20\*\* up/);
    expect(d).toContain('nsenter --net=<Docker\'s SandboxKey>');
    expect(d).toContain('accept_source_route');
    const wsd = flat(wsdReadme());
    expect(wsd).toContain("`UPLINK_METHOD = 'container-egress'`");
    expect(wsd).toMatch(/RestrictNamespaces.*CapabilityBoundingSet.*SystemCallFilter.*PrivateUsers/);
    expect(flat(fs.readFileSync(path.join(REPO, 'src', 'cloud', 'README.md'), 'utf8'))).toContain("bandwidth caps (tc on the bridge and inside the container's network namespace)");
    expect(fs.readFileSync(path.join(REPO, 'docs', 'user', 'cloud.md'), 'utf8')).toContain('| network speed | 100 Mbit/s into your workspace, 20 Mbit/s out of it (where your site sets a limit) |');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// release.sh against stubs
// ---------------------------------------------------------------------------------------------------------------

describe('release.sh (static)', () => {
  it('--rollback asks the target release\'s own doctor about the configuration before it switches (spec §13.13 Upgrades and rollbacks)', () => {
    const text = read('release.sh');
    const rollback = text.slice(text.indexOf('  --rollback)'), text.indexOf('  --og)'));
    expect(rollback).toContain('check_target_config "$name"');
    expect(rollback.indexOf('check_target_config "$name"')).toBeLessThan(rollback.indexOf('switch_current'));
    expect(text).toContain('doctor --no-probe --json --config "$CONFIG"');
    expect(text).toMatch(/"\$RELEASES\/\$_name\/bin\/halugraph-cloud\.js"/);
  });

  it('(spec §13.4, §13.9) --rollback checks the uplink of the target after its doctor and before anything changes; the header says so', () => {
    const text = read('release.sh');
    const rollback = text.slice(text.indexOf('  --rollback)'), text.indexOf('  --og)'));
    const config = rollback.indexOf('check_target_config "$name"');
    const uplink = rollback.indexOf('check_target_uplink "$name"');
    expect(config).toBeGreaterThan(0);
    expect(uplink).toBeGreaterThan(config);
    expect(uplink).toBeLessThan(rollback.indexOf('check_maintenance'));
    expect(uplink).toBeLessThan(rollback.indexOf('switch_current'));
    // a release is recognised by its bundle, never by a list of names; the default ACL beside CONFIG (the stubs move both)
    expect(text).toMatch(/^ACL_DEFAULT=\/etc\/halugraph\/acl\.yaml$/m);
    const body = shellFunction(text, 'check_target_uplink').join('\n');
    expect(body).toContain('dist/server/cloud.mjs');
    expect(body).not.toMatch(/\d+\.\d+\.\d+-[0-9a-f]{7}/);
    const header = text.slice(0, text.indexOf('\nset -eu\n')).replace(/\n#\s*/g, ' ').replace(/\s+/g, ' ');
    expect(header).toMatch(/--rollback .*refuses a release that caps the uplink through an IFB while net_up_mbit is set/);
  });

  it('(OpenCode) step 4 of its header names the smoke\'s OpenCode lines; the checks after the smoke die with a named reason', () => {
    const text = read('release.sh');
    const header = text
      .split('\n')
      .slice(1, text.split('\n').findIndex((l) => l === 'set -eu'))
      .map((l) => l.replace(/^#\s?/, ''))
      .join(' ')
      .replace(/\s+/g, ' ');
    expect(header).toMatch(/claude, codex and opencode answer --version \(opencode: a 1\.x, with its update check off\)/);
    expect(text).toContain(`echo "$smoke" | grep -Eqx 'opencode [1-9][0-9]*\\.[0-9]+\\.[0-9]+.*' \\\n  || die "the image's opencode does not start or is not OpenCode 1.x (opencode --version)"`);
    expect(text).toContain(`echo "$smoke" | grep -qx 'opencode autoupdate: off' \\\n  || die "the image lets OpenCode check for updates: ENV OPENCODE_DISABLE_AUTOUPDATE=1 is missing"`);
  });

  it('(plugins) step 4 of its header names the plugin check and both of its lines; step 1 the two plugin pins', () => {
    const text = read('release.sh');
    const header = text
      .split('\n')
      .slice(1, text.split('\n').findIndex((l) => l === 'set -eu'))
      .map((l) => l.replace(/^#\s?/, ''))
      .join(' ')
      .replace(/\s+/g, ' ');
    expect(header).toMatch(/Claude Code's plugin seed passes deploy\/workspace\/claude-plugins-check\.cjs on that project/);
    expect(header).toContain('"claude plugins: ok …" for versions.env\'s two plugin pins, or "claude plugins: none …" when both are none');
    expect(header).toMatch(/the two plugin pins both commits or both none/);
    expect(header).toMatch(/the workspace Dockerfile, \(plugins\) the plugin catalogue, seed script and check, the screenshot script/);
  });

  it('(halugraph AI, spec §13.17) restarts halugraph-ai.service only where it is enabled, between wsd and the gateway', () => {
    const text = read('release.sh');
    const body = shellFunction(text, 'restart_services');
    const wsd = body.indexOf('systemctl restart halugraph-wsd.service');
    const ai = body.indexOf('systemctl restart halugraph-ai.service');
    const gateway = body.indexOf('systemctl restart halugraph-gateway.service');
    expect(wsd).toBeGreaterThan(-1);
    expect(ai).toBeGreaterThan(wsd);
    expect(gateway).toBeGreaterThan(ai);
    // never unconditionally: an install without halugraph AI has no such unit
    expect(body[ai - 1]).toBe('if systemctl is-enabled --quiet halugraph-ai.service; then');
    expect(body[ai + 1]).toBe('fi');
    expect(text.match(/systemctl restart halugraph-ai\.service/g)).toHaveLength(1);
  });

  it('(halugraph AI) warn_changed_units: skips an uninstalled halugraph-ai.service, compares installed drop-ins and the tmpfiles file', () => {
    const text = read('release.sh');
    expect(text).toMatch(/^SYSTEMD_DIR=\/etc\/systemd\/system$/m);
    expect(text).toMatch(/^TMPFILES_DIR=\/etc\/tmpfiles\.d$/m);
    const body = shellFunction(text, 'warn_changed_units').join('\n');
    expect(body).toContain('halugraph-ai.service');
    expect(body).toContain('"$SYSTEMD_DIR"/halugraph-*.service.d/*.conf');
    expect(body).toContain('"$1"/deploy/ornio/*/');
    expect(body).toContain('$TMPFILES_DIR/halugraph.conf');
    expect(body).toContain('deploy/ornio/tmpfiles/halugraph.conf');
    expect(body).not.toContain('/etc/');
  });

  it('(halugraph AI) --rollback refuses while halugraph-ai.service is enabled and the target has no ai-broker; the doctor refusals name ai: and ai_daily_usd', () => {
    const text = read('release.sh');
    const rollback = text.slice(text.indexOf('  --rollback)'), text.indexOf('  --og)'));
    const ai = rollback.indexOf('check_target_ai "$name"');
    expect(ai).toBeGreaterThan(rollback.indexOf('check_target_uplink "$name"'));
    expect(ai).toBeLessThan(rollback.indexOf('check_maintenance'));
    const fn = shellFunction(text, 'check_target_ai').join('\n');
    expect(fn).toContain('systemctl is-enabled --quiet halugraph-ai.service');
    expect(fn).toContain("'ai-broker'");
    expect(fn).toContain('dist/server/cloud.mjs');
    const verdicts = shellFunction(text, 'check_target_config').join('\n');
    expect(verdicts).toMatch(/publish_domain, publishing, project_templates, ai, brand;/);
    expect(verdicts).toMatch(/ai_daily_usd: before halugraph AI/);
    const header = text.slice(0, text.indexOf('\nset -eu\n')).replace(/\n#\s*/g, ' ').replace(/\s+/g, ' ');
    expect(header).toMatch(/restarts halugraph-wsd, halugraph-ai \(where it is enabled\) and halugraph-gateway/);
    expect(header).toMatch(/refuses while halugraph-ai\.service is enabled and the target release has no ai-broker/);
  });

  it('is a POSIX sh script with set -eu before any command, and executable', () => {
    const text = read('release.sh');
    expect(text.startsWith('#!/bin/sh\n')).toBe(true);
    const firstCommand = text.split('\n').findIndex((l) => l.trim() !== '' && !l.startsWith('#'));
    expect(text.split('\n')[firstCommand]).toBe('set -eu');
    if (!LINUX_ONLY) expect(fs.statSync(path.join(DEPLOY, 'release.sh')).mode & 0o111).not.toBe(0);
  });
});

interface Stubbed {
  root: string;
  /** The screenshot stub's pictures (OG_FIXTURE_NAMES). */
  og: string;
  script: string;
  build: string;
  log: string;
  /** Where release.sh asks wsd (its admin socket, moved into the temp folder). */
  wsdSocket: string;
  run(args: string[], env?: Record<string, string>): Promise<{ code: number | null; out: string }>;
  calls(): string[];
}

const tmpDirs: string[] = [];
/**
 * The process groups of release.sh runs still going: each run is its own group, so a run that hangs is ended with
 * everything it started (its pipeline's subshells, a stub container), never only its first process.
 */
const runningGroups = new Set<number>();
const killGroup = (pgid: number) => {
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch {
    // gone
  }
};
afterAll(async () => {
  for (const g of runningGroups) killGroup(g);
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
});

/**
 * The stubs on release.sh's PATH. docker: `build`, the smoke `run`, `image inspect`, `tag`; a `run` of og-shot.mjs (step
 * 4b, spec §13.14) plays `STUB_OG_MODE_<scale>` (default ok: the PNG in `STUB_OG_PNG_<scale>`) after its facts line
 * (with a raw ESC byte) on stderr and exits `STUB_OG_EXIT_<scale>`; `rm -f` of a container is logged. rm logs the size
 * of every file of a `.og` work folder before it removes one (what the capture wrote); cp fails half-way into an og/
 * folder with STUB_CP_FAIL=og, chown on an og/ path with STUB_CHOWN_FAIL=og; timeout is logged and is the real one.
 */
const STUBS: Record<string, string> = {
  id: 'if [ "$1" = -u ]; then echo "${STUB_UID:-0}"; else exec /usr/bin/id "$@"; fi',
  chown: 'echo "chown $*" >> "$STUB_LOG"; if [ "${STUB_CHOWN_FAIL:-}" = og ]; then case "$*" in */og*) echo "chown: changing ownership: Operation not permitted" >&2; exit 1 ;; esac; fi',
  rm: [
    'for a in "$@"; do case "$a" in */.*.og) if [ -d "$a" ]; then find "$a" -type f | sort | while IFS= read -r f; do echo "og-work $(wc -c < "$f" | tr -d " ") ${f#"$a"/}" >> "$STUB_LOG"; done; fi ;; esac; done',
    'exec /bin/rm "$@"',
  ].join('\n'),
  cp: [
    'for a in "$@"; do last=$a; done',
    'if [ "${STUB_CP_FAIL:-}" = og ]; then case "$last" in */og/* | */og) echo "cp $*" >> "$STUB_LOG"; head -c 700 "$1" > "$last" 2>/dev/null; echo "cp: error writing \'$last\': No space left on device" >&2; exit 1 ;; esac; fi',
    'exec /bin/cp "$@"',
  ].join('\n'),
  // STUB_TIMEOUT_KILL=<s>: timeout's -k grace (30 s in release.sh) that long instead, so a test sees the KILL soon; the
  // log keeps release.sh's own arguments
  timeout: 'echo "timeout $1 $2 $3 $4 $5" >> "$STUB_LOG"; if [ -n "${STUB_TIMEOUT_KILL:-}" ] && [ "$1" = -k ]; then shift 2; exec /usr/bin/timeout -k "$STUB_TIMEOUT_KILL" "$@"; fi; exec /usr/bin/timeout "$@"',
  // is-active: what release.sh asks when wsd's socket does not answer (stopped, starting, or stopping); "none": no output
  // (halugraph AI) is-enabled: STUB_AI_ENABLED=1 says halugraph-ai.service is enabled (the owner turned halugraph AI on)
  systemctl: 'echo "systemctl $*" >> "$STUB_LOG"; if [ "$1" = is-active ]; then [ "${STUB_WSD_STATE:-inactive}" = none ] || echo "${STUB_WSD_STATE:-inactive}"; [ "${STUB_WSD_STATE:-inactive}" = active ]; fi; if [ "$1" = is-enabled ]; then case "$*" in *halugraph-ai.service*) [ "${STUB_AI_ENABLED:-}" = 1 ]; exit $? ;; esac; exit 1; fi',
  sleep: 'exit 0',
  // the gateway reports the release it runs from (spec §13.9, D3: config.version is the release name)
  curl: 'echo "curl $*" >> "$STUB_LOG"; printf \'{"ok":true,"version":"%s"}\' "${STUB_HEALTH_VERSION:-$(basename "$(readlink "$STUB_CURRENT")")}"',
  docker: [
    'echo "docker $*" >> "$STUB_LOG"',
    'case "$1 $*" in',
    '  "run "*og-shot.mjs*)',
    '    scale=; prev=; for a in "$@"; do [ "$prev" = --scale ] && scale=$a; prev=$a; done',
    '    case "$scale" in 1 | 2) ;; *) echo "stub: no --scale" >&2; exit 9 ;; esac',
    '    printf \'og-shot: starting halugraph (/opt/halugraph/bin/halugraph.js)\\nog-shot: facts {"scale":%s,"fonts":[{"family":"DejaVu Sans","glyphs":72}],"x":"\\033[31m"}\\n\' "$scale" >&2',
    '    eval "mode=\\${STUB_OG_MODE_$scale:-ok} png=\\${STUB_OG_PNG_$scale:-} code=\\${STUB_OG_EXIT_$scale:-0}"',
    '    case "$mode" in',
    '      ok) cat "$png" ;;',
    '      small | big) cat "$STUB_OG_DIR/$mode-$scale.png" ;;',
    '      text) echo "og-shot: not a picture" ;;',
    '      empty) ;;',
    '      flood-out) cat /dev/zero ;;',
    '      flood-err) cat "$png"; head -c 300000 /dev/zero >&2 || true ;;',
    // busy until the host's timeout ends it (bounded at 60 s, so a broken timeout cannot leave it running)
    '      hang) t=$(/bin/date +%s); while [ $(($(/bin/date +%s) - t)) -lt 60 ]; do :; done ;;',
    '    esac',
    '    exit "$code" ;;',
    'esac',
    'case "$1" in',
    '  build) exit "${STUB_BUILD_EXIT:-0}" ;;',
    '  rm) exit 0 ;;',
    // the smoke's lines in its order (the browsers' lines through %b: real newlines, so release.sh reads the same under
    // dash and bash); the wrappers' --version lines as Playwright 1.63's x64 browsers print them (Chrome
    // for Testing ends its line with a space; arm64 has Playwright's own Chromium build: "Chromium 153.0.8010.12")
    // (OpenCode) its version as `echo "opencode $(opencode --version)"` prints it, and its update check as the smoke reads
    // OPENCODE_DISABLE_AUTOUPDATE (an empty value: the line missing); (plugins) the plugin check's lines
    // (STUB_SMOKE_PLUGINS, through %b: run() gives the ok line for the repository's pins)
    // STUB_SMOKE_HANG=1: a smoke container that never ends (busy until the host's timeout ends it; bounded at 60 s);
    // =term: one that also ignores the SIGTERM (only timeout's KILL ends it)
  '  run) if [ -n "${STUB_SMOKE_HANG:-}" ]; then [ "$STUB_SMOKE_HANG" != term ] || trap "" TERM; t=$(/bin/date +%s); while [ $(($(/bin/date +%s) - t)) -lt 60 ]; do :; done; exit 0; fi; printf "halugraph %s\\nv22.20.0\\ngit version 2.43.0\\n2.1.0 (Claude Code)\\ncodex-cli 0.50.0\\n%s\\n%s\\n%s\\n%b\\nVersion 1.63.0\\n%s\\n%s\\n%b\\n" "${STUB_SMOKE_VERSION:-0.1.0}" "${STUB_SMOKE_OPENCODE-opencode 1.18.34}" "${STUB_SMOKE_OPENCODE_UPDATE-opencode autoupdate: off}" "${STUB_SMOKE_PROJECT-project: created}" "${STUB_SMOKE_PLUGINS-}" "${STUB_SMOKE_CHROMIUM-Google Chrome for Testing 153.0.8010.12 }" "${STUB_SMOKE_FIREFOX-Mozilla Firefox 155.0}" "${STUB_SMOKE_BROWSERS-playwright chromium: ok\\nplaywright firefox: ok\\nplaywright webkit: ok}"; exit "${STUB_RUN_EXIT:-0}" ;;',
    '  image) exit "${STUB_IMAGE_EXIT:-0}" ;;',
    'esac',
  ].join('\n'),
};

/** A real PNG (8-bit RGB, filter 0) of `width` × `height`: the editor's background with a seeded noise block (> 1 KiB). */
function makePng(width: number, height: number, seed: number): Buffer {
  const rng = makeRng(seed);
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height, 0x1f);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter: none
    if (y < 96) for (let x = 0; x < 96 * 3; x++) raw[y * stride + 1 + x] = rng.int(256);
  }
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
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/**
 * A release's `bin/halugraph-cloud.js` as the stubs need it: `doctor` logs its call (with its own path, so a test sees
 * whose doctor ran) and prints a `--json` report whose configuration check is `config` and, when that passes, whose ACL
 * check is `acl` (`acl: null` leaves it out) — next to a failing Docker check, which `release.sh --rollback` must not
 * care about (only the configuration, the ACL and, when there is one, the `brand` checks decide). `config: null` prints text
 * that is no report.
 */
function stubLauncher(config: { status: 'pass' | 'fail'; detail?: string } | null, acl: { status: 'pass' | 'fail'; detail?: string } | null = { status: 'pass' }, brand: { status: 'pass' | 'warn' | 'fail'; detail?: string } | null = null): string {
  return [
    '#!/usr/bin/env node',
    "const fs = require('fs');",
    // *(installers)* `downloads --check <dir> --release <R>` (spec §13.9, §14.9): logs its call and answers as
    // STUB_DOWNLOADS says — ok (default), `refused:<reason>`, silent (exit 0, nothing printed), usage (an older
    // halugraph-cloud without the subcommand: exit 2), crash (its ok line, then exit 3)
    "if (process.argv[2] === 'downloads') {",
    "  fs.appendFileSync(process.env.STUB_LOG, 'downloads ' + __filename + ' ' + process.argv.slice(3).join(' ') + '\\n');",
    "  const mode = process.env.STUB_DOWNLOADS || 'ok';",
    "  const release = process.argv[process.argv.indexOf('--release') + 1];",
    "  if (mode === 'ok') { console.log('downloads: ok — ' + release + ', seq 1791012345, key 0123456789abcdef, halugraph-' + release + '-windows-setup.exe 3.4 MB, install.sh 26 KB'); process.exit(0); }",
    "  if (mode === 'silent') process.exit(0);",
    "  if (mode === 'crash') { console.log('downloads: ok — ' + release); process.exit(3); }",
    "  if (mode === 'usage') { console.error('halugraph-cloud: unknown subcommand \"downloads\"'); process.exit(2); }",
    "  console.log('downloads: refused — ' + mode.replace(/^refused:/, ''));",
    '  process.exit(1);',
    '}',
    "if (process.argv[2] === 'doctor') {",
    "  fs.appendFileSync(process.env.STUB_LOG, 'doctor ' + __filename + ' ' + process.argv.slice(3).join(' ') + '\\n');",
    config === null
      ? "  console.log('halugraph-cloud: unknown command');"
      : `  const config = Object.assign({ id: 'config', title: 'configuration ' + process.argv[process.argv.indexOf('--config') + 1] }, ${JSON.stringify(config)});`,
    config === null ? '' : `  const acl = ${JSON.stringify(acl === null ? null : { id: 'acl', title: 'ACL /etc/halugraph/acl.yaml', ...acl })};`,
    `  const brand = ${JSON.stringify(brand === null ? null : { id: 'brand', title: 'brand', ...brand })};`,
    config === null
      ? ''
      : "  console.log(JSON.stringify({ findings: config.status === 'pass' ? [config, ...(acl ? [acl] : []), ...(brand ? [brand] : []), { id: 'docker', status: 'fail', title: 'Docker Engine', detail: 'Docker does not answer', fix: 'x' }] : [config], facts: {}, exitCode: 1 }, null, 2));",
    '  process.exit(1);',
    '}',
    '',
  ].join('\n');
}

/**
 * *(installers)* A build's `dist/downloads/` as `npm run package` and `npm run sign-release` leave it (spec §14.8, §14.9):
 * the one-line manifest naming the five files, its signature line, and the files (their bytes do not matter here: the
 * stub `downloads --check` answers as STUB_DOWNLOADS says; the real reader has its own tests).
 */
const STUB_RELEASE_FILES = [
  ['windows-setup', 'halugraph-0.1.0-abc1234-windows-setup.exe'],
  ['windows', 'halugraph-0.1.0-abc1234-windows.tar.gz'],
  ['macos', 'halugraph-0.1.0-abc1234-macos.tar.gz'],
  ['linux', 'halugraph-0.1.0-abc1234-linux.tar.gz'],
  ['install-sh', 'install.sh'],
] as const;
const STUB_DOWNLOADS: Record<string, string> = {
  'dist/downloads/latest.json': `${JSON.stringify({
    schema: 1,
    seq: 1791012345,
    release: '0.1.0-abc1234',
    version: '0.1.0',
    commit: 'abc1234',
    node: 22,
    files: STUB_RELEASE_FILES.map(([kind, name]) => ({ kind, name, size: name.length, sha256: '0'.repeat(64) })),
  })}\n`,
  'dist/downloads/latest.json.sig': `ed25519 0123456789abcdef ${Buffer.alloc(64, 7).toString('base64')}\n`,
  ...Object.fromEntries(STUB_RELEASE_FILES.map(([, name]) => [`dist/downloads/${name}`, name])),
};

const MIB = 1024 * 1024;
/**
 * The screenshot stub's pictures: `shot-<scale>.png` (what a good shot prints), `other-<scale>.png` (another good shot),
 * `small-<scale>.png` (1200 × 600, 2400 × 1200), `big-<scale>.png` (the right PNG header, past the cap), `heavy-1.png`
 * (a good one of more than 300 000 bytes).
 */
let ogFixtureDir: Promise<string> | null = null;
function ogFixtures(): Promise<string> {
  ogFixtureDir ??= (async () => {
    const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-release-og-')));
    tmpDirs.push(dir);
    const files: Record<string, Buffer> = {
      'shot-1.png': makePng(1200, 630, 1),
      'shot-2.png': makePng(2400, 1260, 2),
      'other-1.png': makePng(1200, 630, 3),
      'other-2.png': makePng(2400, 1260, 4),
      'small-1.png': makePng(1200, 600, 5),
      'small-2.png': makePng(2400, 1200, 6),
      'big-1.png': Buffer.concat([makePng(1200, 630, 7), Buffer.alloc(4 * MIB)]),
      'big-2.png': Buffer.concat([makePng(2400, 1260, 8), Buffer.alloc(8 * MIB)]),
      // a good picture past WhatsApp's ~300 KB
      'heavy-1.png': Buffer.concat([makePng(1200, 630, 9), Buffer.alloc(400_000)]),
    };
    for (const [name, bytes] of Object.entries(files)) await fsp.writeFile(path.join(dir, name), bytes);
    return dir;
  })();
  return ogFixtureDir;
}

async function stubbed(): Promise<Stubbed> {
  const root = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-release-')));
  tmpDirs.push(root);
  const bin = path.join(root, 'stub bin');
  await fsp.mkdir(bin);
  for (const [name, body] of Object.entries(STUBS)) {
    await fsp.writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  // the script under test, with its fixed host paths moved into the temp folder
  const host = path.join(root, 'host');
  await fsp.mkdir(path.join(host, 'etc'), { recursive: true });
  await fsp.writeFile(path.join(host, 'etc', 'cloud.yaml'), 'public_url: https://halugraph.example   # test\n');
  // the ACL a cloud.yaml without `acl:` names (release.sh's ACL_DEFAULT, moved here like CONFIG): the shipped example
  await fsp.writeFile(path.join(host, 'etc', 'acl.yaml'), read('acl.yaml'));
  const script = path.join(root, 'release.sh');
  const text = read('release.sh')
    .replace('RELEASES=/opt/halugraph/releases', `RELEASES='${host}/opt/releases'`)
    .replace('CURRENT=/opt/halugraph/current', `CURRENT='${host}/opt/current'`)
    .replace('CONFIG=/etc/halugraph/cloud.yaml', `CONFIG='${host}/etc/cloud.yaml'`)
    .replace('ACL_DEFAULT=/etc/halugraph/acl.yaml', `ACL_DEFAULT='${host}/etc/acl.yaml'`)
    .replace('WSD_ADMIN_SOCKET=/run/halugraph-wsd/admin.sock', `WSD_ADMIN_SOCKET='${host}/run/admin.sock'`)
    // (halugraph AI) where the installed units, drop-ins and tmpfiles snippet are compared (warn_changed_units)
    .replace('SYSTEMD_DIR=/etc/systemd/system', `SYSTEMD_DIR='${host}/etc/systemd/system'`)
    .replace('TMPFILES_DIR=/etc/tmpfiles.d', `TMPFILES_DIR='${host}/etc/tmpfiles.d'`)
    .replace('SSHD_DIR=/etc/ssh/sshd_config.d', `SSHD_DIR='${host}/etc/ssh/sshd_config.d'`)
    .replace('NODE=/usr/bin/node', `NODE='${process.execPath}'`)
    // the screenshot step's host time limits (spec §13.14: 300 s / 180 s), 3 s here
    .replace('OG_LIMIT_1=300', 'OG_LIMIT_1=3')
    .replace('OG_LIMIT_2=180', 'OG_LIMIT_2=3')
    // the smoke container's host time limit (900 s on ornio), 3 s here
    .replace('SMOKE_LIMIT=900', 'SMOKE_LIMIT=3');
  expect(text).not.toContain('/opt/halugraph/releases\n');
  expect(text).not.toMatch(/^(CONFIG|ACL_DEFAULT)=\/etc\//m); // never the host's own configuration
  expect(text).not.toContain('/run/halugraph-wsd/admin.sock\n');
  expect(text).not.toMatch(/^(SYSTEMD_DIR|TMPFILES_DIR|SSHD_DIR)=\/etc\//m);
  expect(text).not.toContain('NODE=/usr/bin/node\n');
  expect(text).not.toMatch(/^OG_LIMIT_[12]=(?!3$)/m);
  expect(text).not.toMatch(/^SMOKE_LIMIT=(?!3$)/m);
  await fsp.mkdir(path.join(host, 'run'));
  await fsp.writeFile(script, text, { mode: 0o755 });
  // a build as `npm run build` + the copy of step 5 leave it
  const build = path.join(root, 'halugraph build ✨');
  const files: Record<string, string> = {
    'bin/halugraph.js': '#!/usr/bin/env node\n',
    'bin/halugraph-cloud.js': stubLauncher({ status: 'pass' }),
    'dist/server/cli.mjs': '//\n',
    'dist/server/cloud.mjs': '//\n',
    'dist/ui/index.html': '<!doctype html>\n',
    'dist/dashboard/index.html': '<!doctype html>\n',
    'dist/build-info.json': '{\n  "version": "0.1.0",\n  "commit": "abc1234",\n  "dirty": false\n}\n',
    'templates/project/AGENTS.md': '# agents\n',
    'package.json': '{\n  "name": "halugraph",\n  "version": "0.1.0"\n}\n',
    'deploy/workspace/Dockerfile': 'FROM scratch\n',
    'deploy/workspace/versions.env': filledVersions(),
    'deploy/workspace/og-shot.mjs': '// the screenshot script (mounted read-only into the screenshot container)\n',
    // *(plugins)* the Dockerfile's COPYs of the plugin seed step (spec §13.4)
    'templates/claude-plugins-catalog.json': '{}\n',
    'deploy/workspace/claude-plugins-seed.sh': '#!/usr/bin/env bash\n',
    'deploy/workspace/claude-plugins-check.cjs': '#!/usr/bin/env node\n',
    'deploy/ornio/release.sh': '#!/bin/sh\n',
    // *(installers)* `npm run package` + `npm run sign-release` (spec §14.9): the manifest, its signature, the five files
    ...STUB_DOWNLOADS,
  };
  for (const [rel, body] of Object.entries(files)) {
    await fsp.mkdir(path.dirname(path.join(build, rel)), { recursive: true });
    await fsp.writeFile(path.join(build, rel), body);
  }
  await fsp.cp(path.join(DEPLOY, 'systemd'), path.join(build, 'deploy', 'ornio', 'systemd'), { recursive: true });
  // (halugraph AI) the drop-ins and the tmpfiles snippet, which warn_changed_units compares with the installed ones
  await fsp.cp(path.join(DEPLOY, 'auth-password'), path.join(build, 'deploy', 'ornio', 'auth-password'), { recursive: true });
  await fsp.cp(path.join(DEPLOY, 'tmpfiles'), path.join(build, 'deploy', 'ornio', 'tmpfiles'), { recursive: true });
  await fsp.cp(path.join(DEPLOY, 'sshd'), path.join(build, 'deploy', 'ornio', 'sshd'), { recursive: true });
  // the pictures the screenshot stub prints (real PNGs; the refused ones too), one folder for every test
  const og = await ogFixtures();
  const log = path.join(root, 'calls.log');
  await fsp.writeFile(log, '');
  return {
    root,
    og,
    script,
    build,
    log,
    wsdSocket: path.join(host, 'run', 'admin.sock'),
    run: (args, env = {}) =>
      new Promise((resolve) => {
        // /bin/sh (dash on Ubuntu, as on ornio); HALUGRAPH_TEST_RELEASE_SHELL=/bin/bash runs the same cases under bash
        const child = spawn(process.env.HALUGRAPH_TEST_RELEASE_SHELL || '/bin/sh', [script, ...args], {
          cwd: root,
          env: {
            PATH: `${bin}:/usr/bin:/bin`,
            HOME: root,
            LANG: 'C.UTF-8',
            STUB_LOG: log,
            STUB_CURRENT: path.join(host, 'opt', 'current'),
            STUB_OG_DIR: og,
            STUB_OG_PNG_1: path.join(og, 'shot-1.png'),
            STUB_OG_PNG_2: path.join(og, 'shot-2.png'),
            STUB_SMOKE_PLUGINS: PLUGINS_OK_LINE,
            ...env,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true, // its own process group (see runningGroups)
        });
        const pgid = child.pid!;
        runningGroups.add(pgid);
        let out = '';
        child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
        child.stderr.setEncoding('utf8').on('data', (d: string) => (out += d));
        // before vitest's own 30 s: a hung run is ended here, with its whole group
        const timer = setTimeout(() => killGroup(pgid), 25_000);
        child.on('close', (code) => {
          clearTimeout(timer);
          runningGroups.delete(pgid);
          resolve({ code, out });
        });
      }),
    calls: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean),
  };
}

describe.skipIf(LINUX_ONLY)('release.sh against stubs (cloud mode is Linux-only (spec §13))', () => {
  it('installs a release: copy, image, smoke, tag, switch, restart, health', async () => {
    const s = await stubbed();
    const r = await s.run([s.build]);
    expect(r.code, r.out).toBe(0);
    const releases = path.join(s.root, 'host', 'opt', 'releases');
    const dest = path.join(releases, '0.1.0-abc1234');
    expect(fs.readdirSync(releases)).toEqual(['0.1.0-abc1234']); // no partial folder left
    // the copied build and the release's editor screenshot (step 4b, below)
    expect(fs.readdirSync(dest).sort()).toEqual(['bin', 'deploy', 'dist', 'og', 'package.json', 'templates']);
    expect(fs.readlinkSync(path.join(s.root, 'host', 'opt', 'current'))).toBe(dest);
    const calls = s.calls();
    const at = (re: RegExp) => calls.findIndex((c) => re.test(c));
    // built as a candidate; the release name (what wsd starts: halugraph-workspace:<config.version>) only after the smoke
    expect(calls[at(/^docker build/)]).toContain('-t halugraph-workspace:candidate-0.1.0-abc1234');
    expect(calls[at(/^docker build/)]).not.toMatch(/-t halugraph-workspace:0\.1\.0/);
    expect(calls[at(/^docker build/)]).toContain('--label org.halugraph.version=0.1.0-abc1234');
    // every pin of versions.env as a build argument, in file order (the Dockerfile checks them against the file)
    const pins = pinKeys();
    expect(pins.length).toBeGreaterThanOrEqual(6);
    const args = [...calls[at(/^docker build/)].matchAll(/--build-arg (\S+)/g)].map((m) => m[1]);
    // the values of the filled-in file: the repository's real pins (fake ones only where the repository says UNSET)
    const filled = new Map([...filledVersions().matchAll(/^([A-Z0-9_]+)=(.*)$/gm)].map((m) => [m[1], m[2]]));
    expect(args).toEqual(pins.map((k) => `${k}=${filled.get(k)}`));
    expect(calls[at(/^docker run/)]).toMatch(/--network none --read-only .*--cap-drop ALL --security-opt no-new-privileges=true/);
    expect(at(/^docker run/)).toBeGreaterThan(at(/^docker build/));
    expect(calls[at(/^docker run/)]).toContain('halugraph-workspace:candidate-0.1.0-abc1234');
    // the image's browser wrappers start (deploy/workspace/chromium.sh, firefox.sh: `chromium` / `firefox` on the PATH);
    // a failing one does not end the smoke, so its own check below names it
    expect(calls[at(/^docker run/)]).toContain('&& playwright --version && { chromium --version || true; } && { firefox --version || true; } && node /usr/local/share/halugraph/playwright-check.cjs');
    expect(r.out).toContain('release: smoke: Mozilla Firefox 155.0\n');
    // (OpenCode) its version and whether its update check is off (the image's ENV), each on a line of its own
    expect(calls[at(/^docker run/)]).toContain(
      '&& codex --version && echo "opencode $(opencode --version)" && { [ "${OPENCODE_DISABLE_AUTOUPDATE:-}" = 1 ] && echo "opencode autoupdate: off" || echo "opencode autoupdate: ON"; } && halugraph init',
    );
    expect(r.out).toContain('release: smoke: opencode 1.18.34\n');
    expect(r.out).toContain('release: smoke: opencode autoupdate: off\n');
    expect(at(/^docker tag halugraph-workspace:candidate-0\.1\.0-abc1234 halugraph-workspace:0\.1\.0-abc1234$/)).toBeGreaterThan(at(/^docker run/)); // tagged only after the smoke
    // never the bare package version: a release is named <version>-<sha7> everywhere (image, container label, ui folder)
    expect(calls.filter((c) => /halugraph-workspace:0\.1\.0( |$)/.test(c))).toEqual([]);
    expect(calls[at(/^curl/)]).toBeDefined();
    expect(r.out).toMatch(/\/_\/health answers .*"version":"0\.1\.0-abc1234"/);
    // wsd's socket does not answer here: release.sh asks systemd whether it is stopping (before the copy and the switch)
    expect(calls.filter((c) => c.startsWith('systemctl'))).toEqual([
      'systemctl is-active halugraph-wsd.service',
      'systemctl is-active halugraph-wsd.service',
      'systemctl daemon-reload',
      'systemctl restart halugraph-wsd.service',
      // (halugraph AI) not enabled here: no restart of halugraph-ai.service
      'systemctl is-enabled --quiet halugraph-ai.service',
      'systemctl restart halugraph-gateway.service',
    ]);
    expect(r.out).toMatch(/wsd is not running/);
    expect(calls[at(/^curl/)]).toContain('Host: halugraph.example');
    expect(r.out).toContain('0.1.0-abc1234 is live');
  });

  it('a second release keeps the first, and --rollback switches back (its image keeps its own name)', async () => {
    const s = await stubbed();
    expect((await s.run([s.build])).code).toBe(0);
    await fsp.writeFile(path.join(s.build, 'dist', 'build-info.json'), '{"version": "0.1.0", "commit": "def5678", "dirty": true}\n');
    const second = await s.run([s.build]);
    expect(second.code, second.out).toBe(0);
    expect(second.out).toMatch(/uncommitted changes/);
    const opt = path.join(s.root, 'host', 'opt');
    expect(fs.readdirSync(path.join(opt, 'releases')).sort()).toEqual(['0.1.0-abc1234', '0.1.0-def5678']);
    expect(path.basename(fs.readlinkSync(path.join(opt, 'current')))).toBe('0.1.0-def5678');
    const back = await s.run(['--rollback', '0.1.0-abc1234']);
    expect(back.code, back.out).toBe(0);
    expect(path.basename(fs.readlinkSync(path.join(opt, 'current')))).toBe('0.1.0-abc1234');
    // the release's own image is still there; nothing is retagged (each release names its image)
    expect(s.calls()).toContain('docker image inspect halugraph-workspace:0.1.0-abc1234');
    expect(s.calls().filter((c) => c.startsWith('docker tag')).length).toBe(2); // one per install, none for the rollback
    expect(back.out).toMatch(/"version":"0\.1\.0-abc1234"/);
  });

  it('--rollback refuses a target release that cannot read cloud.yaml (its own doctor says why) — nothing is switched or restarted', async () => {
    const s = await stubbed();
    expect((await s.run([s.build])).code).toBe(0);
    await commit(s, 'def5678');
    expect((await s.run([s.build])).code).toBe(0);
    const releases = releasesOf(s);
    // the older release does not know a key the configuration now has (spec §13.13: publish_domain, publishing)
    const unknown = `${path.join(s.root, 'host', 'etc', 'cloud.yaml')}: unknown key "publish_domain"`;
    await fsp.writeFile(path.join(releases, '0.1.0-abc1234', 'bin', 'halugraph-cloud.js'), stubLauncher({ status: 'fail', detail: unknown }));
    const before = s.calls().length;
    const r = await s.run(['--rollback', '0.1.0-abc1234']);
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain(`0.1.0-abc1234 cannot read ${path.join(s.root, 'host', 'etc', 'cloud.yaml')}: ${unknown}`);
    expect(r.out).toMatch(/remove the keys that release does not know first \(e\.g\. publish_domain, publishing, project_templates/);
    expect(r.out).toMatch(/nothing was switched/);
    expect(currentOf(s)).toBe('0.1.0-def5678');
    const calls = s.calls().slice(before);
    // the target's own doctor ran, with the configuration the gateway reads; nothing was restarted
    expect(calls.filter((c) => c.startsWith('doctor '))).toEqual([`doctor ${path.join(releases, '0.1.0-abc1234', 'bin', 'halugraph-cloud.js')} --no-probe --json --config ${path.join(s.root, 'host', 'etc', 'cloud.yaml')}`]);
    expect(calls.filter((c) => /^systemctl (daemon-reload|restart)/.test(c))).toEqual([]);
    // a doctor that gives no configuration check (it crashed, or printed something else) is refused as well
    await fsp.writeFile(path.join(releases, '0.1.0-abc1234', 'bin', 'halugraph-cloud.js'), stubLauncher(null));
    const silent = await s.run(['--rollback', '0.1.0-abc1234']);
    expect(silent.code, silent.out).toBe(1);
    expect(silent.out).toMatch(/0\.1\.0-abc1234's doctor did not check .*cloud\.yaml.*nothing was switched/s);
    expect(currentOf(s)).toBe('0.1.0-def5678');
    // once its configuration check passes (other failures of its doctor do not count), the rollback goes on
    await fsp.writeFile(path.join(releases, '0.1.0-abc1234', 'bin', 'halugraph-cloud.js'), stubLauncher({ status: 'pass' }));
    const ok = await s.run(['--rollback', '0.1.0-abc1234']);
    expect(ok.code, ok.out).toBe(0);
    expect(ok.out).toMatch(/0\.1\.0-abc1234's doctor accepts .*cloud\.yaml/);
    expect(currentOf(s)).toBe('0.1.0-abc1234');
  });

  it('--rollback refuses a target release that cannot read acl.yaml (a publish: key it does not know): its gateway would deny every login', async () => {
    const s = await stubbed();
    expect((await s.run([s.build])).code).toBe(0);
    await commit(s, 'def5678');
    expect((await s.run([s.build])).code).toBe(0);
    const releases = releasesOf(s);
    const launcher = path.join(releases, '0.1.0-abc1234', 'bin', 'halugraph-cloud.js');
    // the release before publishing parses acl.yaml with its own rules: an entry's publish key is unknown there
    const unknown = '6:5: unknown key "publish" (allowed: login, password, role, quota_gb)';
    await fsp.writeFile(launcher, stubLauncher({ status: 'pass' }, { status: 'fail', detail: unknown }));
    const before = s.calls().length;
    const r = await s.run(['--rollback', '0.1.0-abc1234']);
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain(`0.1.0-abc1234 cannot read the ACL: ${unknown}`);
    // the entry keys an older release does not know: publish (before publishing), (halugraph AI) ai_daily_usd
    expect(r.out).toMatch(/remove the entry keys it does not know from \/etc\/halugraph\/acl\.yaml first\s+release: \(publish: before publishing, ai_daily_usd: before halugraph AI/);
    expect(r.out).toMatch(/nothing was switched/);
    expect(currentOf(s)).toBe('0.1.0-def5678');
    expect(s.calls().slice(before).filter((c) => /^systemctl (daemon-reload|restart)/.test(c))).toEqual([]);
    // a doctor that checked the configuration but not the ACL is refused as well
    await fsp.writeFile(launcher, stubLauncher({ status: 'pass' }, null));
    const silent = await s.run(['--rollback', '0.1.0-abc1234']);
    expect(silent.code, silent.out).toBe(1);
    expect(silent.out).toMatch(/0\.1\.0-abc1234's doctor did not check .*nothing was switched/s);
    expect(currentOf(s)).toBe('0.1.0-def5678');
    // both pass: the rollback goes on
    await fsp.writeFile(launcher, stubLauncher({ status: 'pass' }, { status: 'pass' }));
    const ok = await s.run(['--rollback', '0.1.0-abc1234']);
    expect(ok.code, ok.out).toBe(0);
    expect(ok.out).toMatch(/0\.1\.0-abc1234's doctor accepts .*cloud\.yaml and the ACL/);
    expect(currentOf(s)).toBe('0.1.0-abc1234');
  });

  it('(brands, spec §13.18) --rollback refuses a target release that cannot use the brand pack: its gateway would not start', async () => {
    const s = await stubbed();
    expect((await s.run([s.build])).code).toBe(0);
    await commit(s, 'def5678');
    expect((await s.run([s.build])).code).toBe(0);
    const launcher = path.join(releasesOf(s), '0.1.0-abc1234', 'bin', 'halugraph-cloud.js');
    const why = '"format" must be 1; the gateway does not start with it';
    await fsp.writeFile(launcher, stubLauncher({ status: 'pass' }, { status: 'pass' }, { status: 'fail', detail: why }));
    const before = s.calls().length;
    const r = await s.run(['--rollback', '0.1.0-abc1234']);
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain(`0.1.0-abc1234 cannot use the brand pack: ${why}`);
    expect(r.out).toMatch(/nothing was switched/);
    expect(currentOf(s)).toBe('0.1.0-def5678');
    expect(s.calls().slice(before).filter((c) => /^systemctl (daemon-reload|restart)/.test(c))).toEqual([]);
    // a warning is no reason to refuse
    await fsp.writeFile(launcher, stubLauncher({ status: 'pass' }, { status: 'pass' }, { status: 'warn', detail: 'a text is not given' }));
    expect((await s.run(['--rollback', '0.1.0-abc1234'])).code).toBe(0);
    expect(currentOf(s)).toBe('0.1.0-abc1234');
  });

  it('(brands) a new release asks its own doctor before the switch, only while cloud.yaml has brand:; refused, it stays installed', async () => {
    const s = await stubbed();
    const doctors = () => s.calls().filter((c) => c.startsWith('doctor '));
    expect((await s.run([s.build])).code).toBe(0);
    expect(doctors()).toEqual([]);
    const yaml = path.join(s.root, 'host', 'etc', 'cloud.yaml');
    const plain = fs.existsSync(yaml) ? await fsp.readFile(yaml, 'utf8') : '';
    await fsp.writeFile(yaml, `${plain}\nbrand: /opt/sample-brand/current\n`);
    await commit(s, 'def5678');
    const launcher = path.join(s.build, 'bin', 'halugraph-cloud.js');
    await fsp.writeFile(launcher, stubLauncher({ status: 'pass' }, { status: 'pass' }, { status: 'fail', detail: 'a new colour is missing' }));
    const before = s.calls().length;
    const r = await s.run([s.build]);
    expect(r.code, r.out).toBe(1);
    expect(doctors()).toHaveLength(1);
    expect(r.out).toContain('0.1.0-def5678 cannot use the brand pack: a new colour is missing');
    expect(r.out).toMatch(/0\.1\.0-def5678 is installed.*--rollback 0\.1\.0-def5678/s);
    expect(currentOf(s)).toBe('0.1.0-abc1234');
    expect(s.calls().slice(before).filter((c) => /^systemctl (daemon-reload|restart)/.test(c))).toEqual([]);
    // the pack repaired: the named command switches to it
    await fsp.writeFile(path.join(releasesOf(s), '0.1.0-def5678', 'bin', 'halugraph-cloud.js'), stubLauncher({ status: 'pass' }, { status: 'pass' }, { status: 'pass' }));
    expect((await s.run(['--rollback', '0.1.0-def5678'])).code).toBe(0);
    expect(currentOf(s)).toBe('0.1.0-def5678');
  });

  it('(halugraph AI, spec §13.17) restarts halugraph-ai.service between wsd and the gateway where it is enabled — the release and a rollback', async () => {
    const s = await stubbed();
    const r = await s.run([s.build], { STUB_AI_ENABLED: '1' });
    expect(r.code, r.out).toBe(0);
    const restarts = (calls: string[]) => calls.filter((c) => /^systemctl (restart|is-enabled)/.test(c));
    expect(restarts(s.calls())).toEqual([
      'systemctl restart halugraph-wsd.service',
      'systemctl is-enabled --quiet halugraph-ai.service',
      'systemctl restart halugraph-ai.service',
      'systemctl restart halugraph-gateway.service',
    ]);
    // a rollback to a release that has the broker restarts it the same way
    await commit(s, 'def5678');
    await fsp.writeFile(path.join(s.build, 'dist', 'server', 'cloud.mjs'), "const CLOUD_SUBCOMMANDS = ['gateway', 'wsd', 'ai-broker', 'ai'];\n");
    expect((await s.run([s.build], { STUB_AI_ENABLED: '1' })).code).toBe(0);
    await fsp.writeFile(path.join(releasesOf(s), '0.1.0-abc1234', 'dist', 'server', 'cloud.mjs'), "const CLOUD_SUBCOMMANDS = ['gateway', 'wsd', 'ai-broker', 'ai'];\n");
    const before = s.calls().length;
    const back = await s.run(['--rollback', '0.1.0-abc1234'], { STUB_AI_ENABLED: '1' });
    expect(back.code, back.out).toBe(0);
    expect(restarts(s.calls().slice(before)).filter((c) => c.startsWith('systemctl restart'))).toEqual([
      'systemctl restart halugraph-wsd.service',
      'systemctl restart halugraph-ai.service',
      'systemctl restart halugraph-gateway.service',
    ]);
  });

  it('(halugraph AI) --rollback refuses while halugraph-ai.service is enabled and the target has no ai-broker — nothing is switched; disabled, it goes on', async () => {
    const s = await stubbed();
    expect((await s.run([s.build])).code).toBe(0);
    await commit(s, 'def5678');
    expect((await s.run([s.build])).code).toBe(0);
    // the stub build's bundle (dist/server/cloud.mjs) names no ai-broker: a release from before halugraph AI
    const before = s.calls().length;
    const r = await s.run(['--rollback', '0.1.0-abc1234'], { STUB_AI_ENABLED: '1' });
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain('0.1.0-abc1234 has no halugraph AI broker (its bundle does not name ai-broker) while halugraph-ai.service is enabled');
    expect(r.out).toMatch(/stop and disable halugraph-ai\.service first \(README\.md "halugraph AI"\) — nothing was switched/);
    expect(currentOf(s)).toBe('0.1.0-def5678');
    expect(s.calls().slice(before).filter((c) => /^systemctl (daemon-reload|restart)/.test(c))).toEqual([]);
    // the unit disabled (stopped and disabled by the owner): the rollback goes on and restarts no broker
    const ok = await s.run(['--rollback', '0.1.0-abc1234']);
    expect(ok.code, ok.out).toBe(0);
    expect(currentOf(s)).toBe('0.1.0-abc1234');
    expect(s.calls().filter((c) => c === 'systemctl restart halugraph-ai.service')).toEqual([]);
  });

  it('(halugraph AI) notes: an uninstalled halugraph-ai.service is none; a unit, drop-in or tmpfiles file of the release that differs from the installed one is one each', async () => {
    const s = await stubbed();
    const sysDir = path.join(s.root, 'host', 'etc', 'systemd', 'system');
    const tmpfilesDir = path.join(s.root, 'host', 'etc', 'tmpfiles.d');
    await fsp.mkdir(sysDir, { recursive: true });
    await fsp.mkdir(tmpfilesDir, { recursive: true });
    // every unit of the release installed as it is, except halugraph-ai.service (halugraph AI is not turned on)
    for (const u of fs.readdirSync(path.join(DEPLOY, 'systemd')).filter((u) => u !== 'halugraph-ai.service')) {
      await fsp.copyFile(path.join(DEPLOY, 'systemd', u), path.join(sysDir, u));
    }
    const notes = (out: string) => out.split('\n').filter((l) => l.startsWith('release: note:'));
    const first = await s.run([s.build]);
    expect(first.code, first.out).toBe(0);
    expect(notes(first.out)).toEqual([]);
    // installed now: equal ones (the unit, the password drop-in, the snippet) give no note …
    await fsp.copyFile(path.join(DEPLOY, 'systemd', 'halugraph-ai.service'), path.join(sysDir, 'halugraph-ai.service'));
    await fsp.mkdir(path.join(sysDir, 'halugraph-gateway.service.d'));
    await fsp.copyFile(path.join(DEPLOY, 'auth-password', 'halugraph-gateway.service.d', 'auth-password.conf'), path.join(sysDir, 'halugraph-gateway.service.d', 'auth-password.conf'));
    await fsp.copyFile(path.join(DEPLOY, 'tmpfiles', 'halugraph.conf'), path.join(tmpfilesDir, 'halugraph.conf'));
    // … and neither does a drop-in of the owner's own (no file of that name in the release)
    await fsp.writeFile(path.join(sysDir, 'halugraph-gateway.service.d', 'local.conf'), '[Service]\nNice=5\n');
    await commit(s, 'def5678');
    const second = await s.run([s.build]);
    expect(second.code, second.out).toBe(0);
    expect(notes(second.out)).toEqual([]);
    // changed on the host: one note each, naming the installed file and the release's
    await fsp.appendFile(path.join(sysDir, 'halugraph-ai.service'), '# edited\n');
    await fsp.appendFile(path.join(sysDir, 'halugraph-gateway.service.d', 'auth-password.conf'), '# edited\n');
    await fsp.appendFile(path.join(tmpfilesDir, 'halugraph.conf'), '# edited\n');
    await commit(s, 'fed9876');
    const third = await s.run([s.build]);
    expect(third.code, third.out).toBe(0);
    const n = notes(third.out);
    expect(n).toHaveLength(3);
    expect(n.find((l) => l.includes('halugraph-ai.service differs from'))).toContain(path.join(sysDir, 'halugraph-ai.service'));
    expect(n.find((l) => l.includes('auth-password.conf'))).toContain('deploy/ornio/auth-password/halugraph-gateway.service.d/auth-password.conf');
    expect(n.find((l) => l.includes('tmpfiles'))).toContain(path.join(tmpfilesDir, 'halugraph.conf'));
    expect(n.join('\n')).not.toContain('local.conf');
  });

  it("(the local model) notes: its tmpfiles file and sshd block give a note only when they are installed and differ", async () => {
    const s = await stubbed();
    const etc = path.join(s.root, 'host', 'etc');
    const tmpfiles = path.join(etc, 'tmpfiles.d', 'halugraph-local.conf');
    const sshd = path.join(etc, 'ssh', 'sshd_config.d', '00-halugraph-local.conf');
    const notes = (out: string) => out.split('\n').filter((l) => l.startsWith('release: note:') && l.includes('halugraph-local.conf'));
    const none = await s.run([s.build]);
    expect(none.code, none.out).toBe(0);
    expect(notes(none.out)).toEqual([]);
    await fsp.mkdir(path.dirname(tmpfiles), { recursive: true });
    await fsp.mkdir(path.dirname(sshd), { recursive: true });
    await fsp.copyFile(path.join(DEPLOY, 'tmpfiles', 'halugraph-local.conf'), tmpfiles);
    await fsp.copyFile(path.join(DEPLOY, 'sshd', 'halugraph-local.conf'), sshd);
    await commit(s, 'def5678');
    const same = await s.run([s.build]);
    expect(same.code, same.out).toBe(0);
    expect(notes(same.out)).toEqual([]);
    await fsp.appendFile(tmpfiles, '# edited\n');
    await fsp.appendFile(sshd, '# edited\n');
    await commit(s, 'fed9876');
    const edited = await s.run([s.build]);
    expect(edited.code, edited.out).toBe(0);
    const n = notes(edited.out);
    expect(n).toHaveLength(2);
    expect(n[0]).toContain(`${tmpfiles} differs from this release's deploy/ornio/tmpfiles/halugraph-local.conf`);
    expect(n[1]).toContain(`${sshd} differs from this release's deploy/ornio/sshd/halugraph-local.conf`);
  });

  it('refuses without root, without a complete build, and an existing release — current never changes', async () => {
    const s = await stubbed();
    const current = path.join(s.root, 'host', 'opt', 'current');
    const notRoot = await s.run([s.build], { STUB_UID: '1000' });
    expect(notRoot.code).toBe(1);
    expect(notRoot.out).toMatch(/run me as root/);
    await fsp.rm(path.join(s.build, 'dist', 'dashboard', 'index.html'));
    const incomplete = await s.run([s.build]);
    expect(incomplete.code).toBe(1);
    expect(incomplete.out).toMatch(/dist\/dashboard\/index\.html is missing/);
    expect(fs.existsSync(current)).toBe(false);
    expect(s.calls().filter((c) => /^(docker|systemctl)/.test(c))).toEqual([]);
    await fsp.writeFile(path.join(s.build, 'dist', 'dashboard', 'index.html'), '<!doctype html>\n');
    expect((await s.run([s.build])).code).toBe(0);
    const again = await s.run([s.build]);
    expect(again.code).toBe(1);
    expect(again.out).toMatch(/exists already/);
  });

  it('a failed image build or smoke test leaves no release, no version tag and current untouched; a rerun works', async () => {
    const s = await stubbed();
    const opt = path.join(s.root, 'host', 'opt');
    const build = await s.run([s.build], { STUB_BUILD_EXIT: '1' });
    expect(build.code).not.toBe(0);
    // an image whose Playwright browser does not open a page is never released (all three: spec §13.4)
    const noWebkit = await s.run([s.build], { STUB_SMOKE_BROWSERS: 'playwright chromium: ok\\nplaywright firefox: ok' });
    expect(noWebkit.code).toBe(1);
    expect(noWebkit.out).toMatch(/Playwright webkit does not open a page/);
    // nor one whose `chromium` / `firefox` on the PATH does not start (an agent once found no browser there)
    const noChromium = await s.run([s.build], { STUB_SMOKE_CHROMIUM: '' });
    expect(noChromium.code).toBe(1);
    expect(noChromium.out).toMatch(/the image's chromium wrapper does not start/);
    const noFirefox = await s.run([s.build], { STUB_SMOKE_FIREFOX: 'sh: 1: firefox: Permission denied' });
    expect(noFirefox.code).toBe(1);
    expect(noFirefox.out).toMatch(/the image's firefox wrapper does not start/);
    expect(noFirefox.out).not.toMatch(/chromium wrapper/);
    // an image that cannot create a project (the first ornio image lacked templates/project) is never released
    const noProject = await s.run([s.build], { STUB_SMOKE_PROJECT: '' });
    expect(noProject.code).toBe(1);
    expect(noProject.out).toMatch(/cannot create a project/);
    const smoke = await s.run([s.build], { STUB_SMOKE_VERSION: '0.0.9' });
    expect(smoke.code).toBe(1);
    expect(smoke.out).toMatch(/another halugraph version/);
    // (OpenCode) an image whose opencode does not start, is a placeholder of an install without its script, or is the
    // archived 0.x program; and one that lets OpenCode check for updates (spec §13.9)
    for (const [label, line] of [
      ['no line', ''],
      ['no version', 'opencode '],
      ['the placeholder', "opencode opencode-ai's postinstall script was not run"],
      ['0.x', 'opencode 0.0.55'],
      ['a version inside text', 'opencode version 1.18.34'],
    ] as const) {
      const r = await s.run([s.build], { STUB_SMOKE_OPENCODE: line });
      expect(r.code, label).toBe(1);
      expect(r.out, label).toContain("release: the image's opencode does not start or is not OpenCode 1.x (opencode --version)");
      expect(r.out, label).not.toMatch(/check for updates/);
    }
    for (const [label, line] of [['ON', 'opencode autoupdate: ON'], ['no line', '']] as const) {
      const r = await s.run([s.build], { STUB_SMOKE_OPENCODE_UPDATE: line });
      expect(r.code, label).toBe(1);
      expect(r.out, label).toContain('release: the image lets OpenCode check for updates: ENV OPENCODE_DISABLE_AUTOUPDATE=1 is missing');
      expect(r.out, label).not.toMatch(/is not OpenCode 1\.x/);
    }
    expect(fs.existsSync(path.join(opt, 'current'))).toBe(false);
    expect(fs.existsSync(path.join(opt, 'releases', '0.1.0-abc1234'))).toBe(false);
    expect(s.calls().filter((c) => c.startsWith('docker tag'))).toEqual([]);
    expect(s.calls().filter((c) => /^systemctl (daemon-reload|restart|start|stop)/.test(c))).toEqual([]);
    // arm64 (ornio): Playwright's own Chromium build names itself "Chromium"; (OpenCode) any 1.x or later passes
    const ok = await s.run([s.build], { STUB_SMOKE_CHROMIUM: 'Chromium 153.0.8010.12', STUB_SMOKE_OPENCODE: 'opencode 12.0.3' });
    expect(ok.code, ok.out).toBe(0);
    expect(fs.readdirSync(path.join(opt, 'releases'))).toEqual(['0.1.0-abc1234']);
  });

  // (OpenCode) the smoke container's own script, run by /bin/sh (dash, as the image's sh) against fake CLIs: the two
  // OpenCode lines come from the image's environment and its `opencode`, and a broken `opencode` does not end the smoke
  // (release.sh's own check names it afterwards)
  it('(OpenCode) the smoke\'s script prints `opencode <version>` and whether OPENCODE_DISABLE_AUTOUPDATE is 1; a broken opencode does not end it', async () => {
    const m = /"\$candidate" sh -c '([^']*)'\)/.exec(read('release.sh'));
    expect(m, 'the smoke container\'s sh -c script').not.toBeNull();
    const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-smoke-script-')));
    tmpDirs.push(dir);
    const bin = path.join(dir, 'bin');
    await fsp.mkdir(bin);
    const project = path.join(dir, 'smoke-project');
    const fakes: Record<string, string> = {
      halugraph: 'case "$1" in --version) echo "halugraph 0.1.0" ;; init) mkdir -p "$2" && : > "$2/.hlg" ;; esac',
      node: 'echo v22.23.3',
      git: 'echo "git version 2.43.0"',
      claude: 'echo "2.1.287 (Claude Code)"',
      codex: 'echo "codex-cli 0.160.0"',
      opencode: 'eval "$FAKE_OPENCODE"',
      playwright: 'echo "Version 1.63.0"',
      chromium: 'echo "Chromium 153.0.8010.12"',
      firefox: 'echo "Mozilla Firefox 155.0"',
      'playwright-check': 'printf "playwright chromium: ok\\nplaywright firefox: ok\\nplaywright webkit: ok\\n"',
    };
    for (const [name, body] of Object.entries(fakes)) await fsp.writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const script = m![1].replaceAll('/tmp/smoke-project', project).replace('node /usr/local/share/halugraph/playwright-check.cjs', 'playwright-check');
    const smoke = (env: Record<string, string>) => {
      const r = spawnSync('/bin/sh', ['-c', script], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, ...env } });
      fs.rmSync(project, { recursive: true, force: true });
      return { code: r.status, lines: r.stdout.split('\n') };
    };
    const good = smoke({ OPENCODE_DISABLE_AUTOUPDATE: '1', FAKE_OPENCODE: 'echo 1.18.34' });
    expect(good.code).toBe(0);
    expect(good.lines).toContain('opencode 1.18.34');
    expect(good.lines).toContain('opencode autoupdate: off');
    expect(good.lines.indexOf('opencode 1.18.34')).toBe(good.lines.indexOf('codex-cli 0.160.0') + 1);
    for (const value of [undefined, '0', 'true', '']) {
      const r = smoke({ ...(value === undefined ? {} : { OPENCODE_DISABLE_AUTOUPDATE: value }), FAKE_OPENCODE: 'echo 1.18.34' });
      expect(r.code, String(value)).toBe(0);
      expect(r.lines, String(value)).toContain('opencode autoupdate: ON');
      expect(r.lines, String(value)).not.toContain('opencode autoupdate: off');
    }
    // the placeholder of an install without its install script: no version, and the smoke goes on to its end
    const broken = smoke({ OPENCODE_DISABLE_AUTOUPDATE: '1', FAKE_OPENCODE: 'echo "opencode-ai\'s postinstall script was not run" >&2; exit 1' });
    expect(broken.code).toBe(0);
    expect(broken.lines).toContain('opencode ');
    expect(broken.lines).toContain('project: created');
    expect(broken.lines).toContain('playwright webkit: ok');
  });

  // (plugins) Claude Code's plugin seed (spec §13.4): the smoke runs deploy/workspace/claude-plugins-check.cjs on the
  // project halugraph init made, in the same nobody / --network none / --read-only container; a failing check does not
  // end the smoke (its lines join the output, 2>&1), release.sh's own grep names it afterwards
  it('(plugins) the smoke\'s script runs the plugin check on the new project after halugraph init, its lines in the output; a failing check does not end the smoke', async () => {
    const text = read('release.sh');
    const m = /"\$candidate" sh -c '([^']*)'\)/.exec(text);
    expect(m, 'the smoke container\'s sh -c script').not.toBeNull();
    expect(m![1]).toContain('&& echo "project: created" && { node /usr/local/share/halugraph/claude-plugins-check.cjs --project /tmp/smoke-project 2>&1 || true; } && playwright --version &&');
    // the same locked-down container as every other smoke line
    expect(text).toContain('smoke=$(timeout -k 30 "$SMOKE_LIMIT" docker run --rm --name "$smoke_container" --runtime runc --init --network none --read-only --tmpfs /tmp:rw,nosuid,nodev,size=512m \\\n  --user 65534:65534 --cap-drop ALL');
    const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-smoke-plugins-')));
    tmpDirs.push(dir);
    const bin = path.join(dir, 'bin');
    await fsp.mkdir(bin);
    const project = path.join(dir, 'smoke-project');
    const fakes: Record<string, string> = {
      halugraph: 'case "$1" in --version) echo "halugraph 0.1.0" ;; init) mkdir -p "$2" && : > "$2/.hlg" ;; esac',
      node: 'echo v22.23.3',
      git: 'echo "git version 2.43.0"',
      claude: 'echo "2.1.287 (Claude Code)"',
      codex: 'echo "codex-cli 0.160.0"',
      opencode: 'echo 1.18.34',
      playwright: 'echo "Version 1.63.0"',
      chromium: 'echo "Chromium 153.0.8010.12"',
      firefox: 'echo "Mozilla Firefox 155.0"',
      'playwright-check': 'printf "playwright chromium: ok\\nplaywright firefox: ok\\nplaywright webkit: ok\\n"',
      // the check: it finds the project halugraph init made, then does what FAKE_PLUGINS_CHECK says
      'plugins-check': `[ "$1" = --project ] && [ -f "$2/.hlg" ] || { echo "plugins-check: no project at $2" >&2; exit 9; }\neval "$FAKE_PLUGINS_CHECK"`,
    };
    for (const [name, body] of Object.entries(fakes)) await fsp.writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const script = m![1]
      .replaceAll('/tmp/smoke-project', project)
      .replace('node /usr/local/share/halugraph/playwright-check.cjs', 'playwright-check')
      .replace('node /usr/local/share/halugraph/claude-plugins-check.cjs', 'plugins-check');
    const smoke = (check: string) => {
      const r = spawnSync('/bin/sh', ['-c', script], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, OPENCODE_DISABLE_AUTOUPDATE: '1', FAKE_PLUGINS_CHECK: check } });
      fs.rmSync(project, { recursive: true, force: true });
      return { code: r.status, lines: r.stdout.split('\n'), stderr: r.stderr };
    };
    const good = smoke(`echo "${PLUGINS_OK_LINE}"`);
    expect(good.code, good.stderr).toBe(0);
    expect(good.lines.indexOf(PLUGINS_OK_LINE)).toBe(good.lines.indexOf('project: created') + 1);
    expect(good.lines).toContain('playwright webkit: ok');
    // a failing check: its line on stderr joins the smoke's output (2>&1), and the smoke goes on to its end
    const failed = smoke('echo "claude-plugins-check: the session does not list the skill example-skills:webapp-testing" >&2; exit 1');
    expect(failed.code).toBe(0);
    expect(failed.lines).toContain('claude-plugins-check: the session does not list the skill example-skills:webapp-testing');
    expect(failed.lines).not.toContain(PLUGINS_OK_LINE);
    expect(failed.lines).toContain('playwright webkit: ok');
  });

  it('(plugins) requires the plugin check\'s ok line for versions.env\'s two plugin pins: a failed check, no line, another pin, the none line or the build\'s seed-ok line stop the release', async () => {
    const s = await stubbed();
    const opt = path.join(s.root, 'host', 'opt');
    const failure = 'claude-plugins-check: the session does not list the skill example-skills:webapp-testing';
    for (const [label, line] of [
      ['a failed check', failure],
      ['no line', ''],
      ['another official pin', PLUGINS_OK_LINE.replace(/@ [0-9a-f]{7} /, '@ 0000000 ')],
      ['another skills pin', PLUGINS_OK_LINE.replace(/ [0-9a-f]{7}\)$/, ' 0000000)')],
      ['the none line', 'claude plugins: none (no seed), 8 skills'],
      ['the build\'s line', PLUGINS_OK_LINE.replace('claude plugins: ok', 'claude plugins: seed ok')],
      ['a line inside text', `x ${PLUGINS_OK_LINE}`],
    ] as const) {
      const r = await s.run([s.build], { STUB_SMOKE_PLUGINS: line });
      expect(r.code, label).toBe(1);
      expect(r.out, label).toContain("release: the image's Claude Code plugins do not load from its seed (deploy/workspace/claude-plugins-check.cjs: see its lines in the smoke's output)");
      if (label === 'a failed check') expect(r.out).toContain(`release: smoke: ${failure}\n`);
    }
    expect(fs.existsSync(path.join(opt, 'current'))).toBe(false);
    expect(fs.existsSync(path.join(opt, 'releases', '0.1.0-abc1234'))).toBe(false);
    expect(s.calls().filter((c) => c.startsWith('docker tag'))).toEqual([]);
    // the check passed: its line in the smoke's output, and the release goes on
    const ok = await s.run([s.build]);
    expect(ok.code, ok.out).toBe(0);
    expect(ok.out).toContain(`release: smoke: ${PLUGINS_OK_LINE}\n`);
    expect(PLUGINS_OK_LINE).toBe('claude plugins: ok (2 plugins, 20 skills @ d182ca4 8a1541c)');
  });

  it('(plugins) a build without the plugin catalogue, the seed script or the check is refused in step 1, before docker or systemctl (the Dockerfile COPYs them)', async () => {
    const s = await stubbed();
    for (const f of ['templates/claude-plugins-catalog.json', 'deploy/workspace/claude-plugins-seed.sh', 'deploy/workspace/claude-plugins-check.cjs']) {
      const file = path.join(s.build, f);
      const body = await fsp.readFile(file);
      await fsp.rm(file);
      const r = await s.run([s.build]);
      expect(r.code, f).toBe(1);
      expect(r.out, f).toContain(`release: ${file} is missing — run npm run build and copy bin dist deploy templates package.json`);
      expect(s.calls().filter((c) => /^(docker|systemctl|chown)/.test(c)), f).toEqual([]);
      await fsp.writeFile(file, body);
    }
    expect((await s.run([s.build])).code).toBe(0);
  });

  it('(plugins) both plugin pins "none": the smoke must report no seed instead; one "none" alone, an empty or a short pin stops before anything is copied or built', async () => {
    const s = await stubbed();
    const versions = path.join(s.build, 'deploy', 'workspace', 'versions.env');
    const releases = path.join(s.root, 'host', 'opt', 'releases');
    const pin = (text: string, key: string, value: string) => text.replace(new RegExp(`^${key}=.*$`, 'm'), `${key}=${value}`);
    for (const [label, text] of [
      ['official none', pin(filledVersions(), 'CLAUDE_PLUGINS_OFFICIAL_COMMIT', 'none')],
      ['skills none', pin(filledVersions(), 'CLAUDE_AGENT_SKILLS_COMMIT', 'none')],
      ['short', pin(filledVersions(), 'CLAUDE_AGENT_SKILLS_COMMIT', '8a1541c')],
      ['missing', filledVersions().replace(/^CLAUDE_AGENT_SKILLS_COMMIT=.*\n/m, '')],
    ] as const) {
      await fsp.writeFile(versions, text);
      const r = await s.run([s.build]);
      expect(r.code, label).toBe(1);
      expect(r.out, label).toMatch(/release: CLAUDE_PLUGINS_OFFICIAL_COMMIT \([^)]*\) and CLAUDE_AGENT_SKILLS_COMMIT \([^)]*\) in .*versions\.env must both be commits \(40 hex\) or both none \(an image without Claude Code's plugin seed\)/);
    }
    expect(s.calls().filter((c) => /^(docker|systemctl|chown)/.test(c))).toEqual([]);
    expect(fs.existsSync(releases) ? fs.readdirSync(releases) : []).toEqual([]);
    // both none: the build gets them as they are; the smoke must print the check's none line (the ok line is wrong now)
    await fsp.writeFile(versions, pin(pin(filledVersions(), 'CLAUDE_PLUGINS_OFFICIAL_COMMIT', 'none'), 'CLAUDE_AGENT_SKILLS_COMMIT', 'none'));
    const withOk = await s.run([s.build]);
    expect(withOk.code).toBe(1);
    expect(withOk.out).toContain('release: the image\'s Claude Code plugin check did not report "claude plugins: none (no seed), <n> skills" (versions.env\'s plugin pins are none; deploy/workspace/claude-plugins-check.cjs: see its lines in the smoke\'s output)');
    const none = await s.run([s.build], { STUB_SMOKE_PLUGINS: 'claude plugins: none (no seed), 8 skills' });
    expect(none.code, none.out).toBe(0);
    expect(s.calls().find((c) => c.startsWith('docker build'))).toContain('--build-arg CLAUDE_PLUGINS_OFFICIAL_COMMIT=none --build-arg CLAUDE_AGENT_SKILLS_COMMIT=none');
    expect(none.out).toContain('release: smoke: claude plugins: none (no seed), 8 skills\n');
  });

  // a smoke that never ends (one hung `claude -p` of the plugin check, a browser that does not start) must not stall
  // the release with a .partial copy left: the smoke container runs like the screenshot's, named, with --init, under a
  // host time limit, removed by name before and after
  it('the smoke container runs under a host time limit (SMOKE_LIMIT, 900 s), named, with --init, removed by name before and after; one that does not end is stopped and the release dies naming the limit', async () => {
    const s = await stubbed();
    const text = read('release.sh');
    expect(text).toMatch(/^SMOKE_LIMIT=900$/m);
    const releases = path.join(s.root, 'host', 'opt', 'releases');
    // a smoke that hangs: stopped at the limit, the release dies (no release, no tag, no current; its .partial copy is
    // what a rerun removes, as after any failed smoke), the container removed by name
    const t0 = Date.now();
    const hung = await s.run([s.build], { STUB_SMOKE_HANG: '1' });
    expect(Date.now() - t0, 'the host limit ended it (the stub would run 60 s)').toBeLessThan(45_000);
    expect(hung.code).toBe(1);
    expect(hung.out).toContain('release: the smoke container did not end within 3 s (stopped):');
    let calls = s.calls();
    const hungRun = calls.findIndex((c) => c.startsWith('docker run'));
    const hungName = /--name (hlg-smoke-\d+) /.exec(calls[hungRun])![1];
    expect(calls.slice(hungRun + 1)).toContain(`docker rm -f ${hungName}`);
    expect(calls.filter((c) => c.startsWith('docker tag'))).toEqual([]);
    expect(fs.readdirSync(releases).filter((d) => !d.startsWith('.'))).toEqual([]);
    expect(fs.existsSync(path.join(s.root, 'host', 'opt', 'current'))).toBe(false);
    // a rerun whose smoke ends: the same container, as the screenshot's run
    const before = calls.length;
    const ok = await s.run([s.build]);
    expect(ok.code, ok.out).toBe(0);
    calls = s.calls().slice(before);
    const run = calls.findIndex((c) => c.startsWith('docker run'));
    const name = /--name (hlg-smoke-\d+) /.exec(calls[run])?.[1];
    expect(name, calls[run]).toBeDefined();
    expect(calls[run]).toMatch(/^docker run --rm --name hlg-smoke-\d+ --runtime runc --init --network none --read-only /);
    expect(calls[run - 2]).toBe(`docker rm -f ${name}`);
    expect(calls[run - 1]).toBe('timeout -k 30 3 docker run'); // the host's limit (3 s here, 900 s on ornio)
    expect(calls[run + 1]).toBe(`docker rm -f ${name}`);
  });

  // timeout exits 137, not 124, when it had to send the KILL: a smoke that ignored the SIGTERM ran out its limit too. A
  // container that died of a SIGKILL before the limit (out of memory: docker run passes its 137 on) is a failed smoke
  it('a smoke container that ignores the host\'s SIGTERM is killed after timeout\'s grace (137): the release dies naming the limit; a 137 before the limit is a failed smoke', async () => {
    const s = await stubbed();
    // the grace 1 s here (30 s in release.sh; the log keeps release.sh's -k 30)
    const t0 = Date.now();
    const killed = await s.run([s.build], { STUB_SMOKE_HANG: 'term', STUB_TIMEOUT_KILL: '1' });
    expect(Date.now() - t0, 'timeout\'s KILL ended it (the stub would run 60 s)').toBeLessThan(45_000);
    expect(killed.code).toBe(1);
    expect(killed.out).toContain('release: the smoke container did not end within 3 s (stopped):');
    expect(killed.out).not.toContain('release: the smoke container failed:');
    const calls = s.calls();
    const run = calls.findIndex((c) => c.startsWith('docker run'));
    expect(calls[run - 1]).toBe('timeout -k 30 3 docker run');
    expect(calls.slice(run + 1)).toContain(`docker rm -f ${/--name (hlg-smoke-\d+) /.exec(calls[run])![1]}`);
    expect(calls.filter((c) => c.startsWith('docker tag'))).toEqual([]);
    // the kernel's KILL within the limit: no word of the limit
    const oom = await s.run([s.build], { STUB_RUN_EXIT: '137' });
    expect(oom.code).toBe(1);
    expect(oom.out).toContain('release: the smoke container failed:');
    expect(oom.out).not.toContain('did not end within');
  });

  it('an UNSET, missing or odd pin stops before anything is copied or built — and names the runbook step', async () => {
    const s = await stubbed();
    const versions = path.join(s.build, 'deploy', 'workspace', 'versions.env');
    const releases = path.join(s.root, 'host', 'opt', 'releases');
    const unset = filledVersions().replace(/^NODE_SHA256_X64=.*$/m, 'NODE_SHA256_X64=UNSET');
    await fsp.writeFile(versions, unset);
    const r = await s.run([s.build]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/NODE_SHA256_X64 is not pinned/);
    expect(r.out).toMatch(/README\.md, step 7/);
    for (const [label, text, re] of [
      ['empty', filledVersions().replace(/^CODEX_VERSION=.*$/m, 'CODEX_VERSION='), /CODEX_VERSION is not pinned/],
      ['injected option', filledVersions().replace(/^NODE_VERSION=.*$/m, 'NODE_VERSION=22.20.0 --network=host'), /NODE_VERSION has an unexpected value/],
      ['shell', filledVersions().replace(/^NODE_VERSION=.*$/m, 'NODE_VERSION=$(id)'), /NODE_VERSION has an unexpected value/],
      ['no pins', '# nothing\n', /no pins in/],
    ] as const) {
      await fsp.writeFile(versions, text);
      const bad = await s.run([s.build]);
      expect(bad.code, label).toBe(1);
      expect(bad.out, label).toMatch(re);
    }
    await fsp.rm(versions);
    const missing = await s.run([s.build]);
    expect(missing.code).toBe(1);
    expect(missing.out).toMatch(/deploy\/workspace\/versions\.env is missing/);
    expect(s.calls().filter((c) => /^(docker|systemctl|chown)/.test(c))).toEqual([]);
    expect(fs.existsSync(releases) ? fs.readdirSync(releases) : []).toEqual([]);
    await fsp.writeFile(versions, filledVersions());
    const ok = await s.run([s.build]);
    expect(ok.code, ok.out).toBe(0);
  });

  it('a gateway that answers another version fails the release and names the rollback', async () => {
    const s = await stubbed();
    expect((await s.run([s.build])).code).toBe(0);
    await fsp.writeFile(path.join(s.build, 'dist', 'build-info.json'), '{"version": "0.1.0", "commit": "def5678", "dirty": false}\n');
    const r = await s.run([s.build], { STUB_HEALTH_VERSION: '0.1.0' }); // a gateway still naming the bare version
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/expected version 0\.1\.0-def5678/);
    expect(r.out).toMatch(/--rollback 0\.1\.0-abc1234/);
  });

  it('refuses a build whose version disagrees with package.json, or whose name is not a release name', async () => {
    const s = await stubbed();
    await fsp.writeFile(path.join(s.build, 'dist', 'build-info.json'), '{"version": "0.2.0", "commit": "abc1234"}\n');
    expect((await s.run([s.build])).out).toMatch(/does not match package\.json/);
    await fsp.writeFile(path.join(s.build, 'dist', 'build-info.json'), '{"version": "0.1.0", "commit": "../../x"}\n');
    const bad = await s.run([s.build]);
    expect(bad.code).toBe(1);
    expect(bad.out).toMatch(/not a release name/);
    expect(fs.existsSync(path.join(s.root, 'host', 'opt', 'releases'))).toBe(false);
    for (const name of ['../0.1.0-abc1234', '0.1.0-abc1234/..', '0.1.0', '-0.1.0-abc1234']) {
      const r = await s.run(['--rollback', name]);
      expect(r.code, name).toBe(1);
    }
  });

  // ------------------------------------------------------------------ volume maintenance (wsd's admin socket)
  /** A wsd on the script's admin socket whose ping answers `answer(n)` (n = how many pings so far). */
  const fakeWsd = async (s: Stubbed, answer: (n: number) => Record<string, unknown>): Promise<RunningWsd & { pings: () => number }> => {
    let n = 0;
    const core = { ping: async () => answer(++n) } as unknown as WsdCore;
    const w = await startWsd({ socketPath: s.wsdSocket, core, scope: 'admin' });
    servers.push(w);
    return { ...w, pings: () => n };
  };
  const servers: RunningWsd[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((w) => w.close()));
  });
  const SHRINK = { seq: 7, verb: 'volume_shrink', since: '2026-10-01T12:00:00.000Z', running: true };

  it('asks wsd before anything is copied: a running volume repair / shrink refuses the release (nothing changes); --force goes on', async () => {
    const s = await stubbed();
    const w = await fakeWsd(s, () => ({ version: '0.0.9-abc0000', maintenance: [SHRINK] }));
    const r = await s.run([s.build]);
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/#7 volume_shrink since 2026-10-01T12:00:00\.000Z/);
    expect(r.out).toMatch(/--force/);
    expect(w.pings()).toBe(1);
    expect(s.calls().filter((c) => /^(docker|systemctl|chown)/.test(c))).toEqual([]);
    expect(fs.existsSync(path.join(s.root, 'host', 'opt', 'releases'))).toBe(false);
    // the operator's override: wsd's own stop still waits for the shrink (the restart blocks until it ends)
    const forced = await s.run(['--force', s.build]);
    expect(forced.code, forced.out).toBe(0);
    expect(forced.out).toMatch(/--force/);
    expect(w.pings()).toBe(1); // not even asked
    expect(s.calls()).toContain('systemctl restart halugraph-wsd.service');
  });

  it('maintenance that starts during the image build: refused before the switch; the release stays installed and --rollback switches to it later', async () => {
    const s = await stubbed();
    let busy = false;
    await fakeWsd(s, (n) => ({ version: 'x', maintenance: n === 2 || busy ? [{ ...SHRINK, verb: 'volume_check', running: false }] : [] }));
    const r = await s.run([s.build]);
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/#7 volume_check since .*waiting for its lock/);
    expect(r.out).toMatch(/--rollback 0\.1\.0-abc1234/);
    const current = path.join(s.root, 'host', 'opt', 'current');
    expect(fs.existsSync(current)).toBe(false);
    expect(fs.existsSync(path.join(s.root, 'host', 'opt', 'releases', '0.1.0-abc1234'))).toBe(true);
    expect(s.calls().filter((c) => /^systemctl (daemon-reload|restart)/.test(c))).toEqual([]);
    busy = true;
    expect((await s.run(['--rollback', '0.1.0-abc1234'])).code).toBe(1); // still running: refused too
    busy = false;
    const later = await s.run(['--rollback', '0.1.0-abc1234']);
    expect(later.code, later.out).toBe(0);
    expect(path.basename(fs.readlinkSync(current))).toBe('0.1.0-abc1234');
  });

  it('a wsd that does not report its maintenance, or one that is stopping, refuses too (unless --force); none running goes on', async () => {
    const s = await stubbed();
    const old = await fakeWsd(s, () => ({ version: 'x' })); // no maintenance list in its ping
    const r = await s.run([s.build]);
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/did not say whether volume maintenance runs/);
    await old.close();
    // wsd's socket is gone while systemd still stops it: it waits for maintenance
    const stopping = await s.run([s.build], { STUB_WSD_STATE: 'deactivating' });
    expect(stopping.code, stopping.out).toBe(1);
    expect(stopping.out).toMatch(/systemd says it is deactivating/);
    await fakeWsd(s, () => ({ version: 'x', maintenance: [] }));
    const ok = await s.run([s.build]);
    expect(ok.code, ok.out).toBe(0);
    expect(ok.out).toMatch(/no volume maintenance runs/);
  });

  it('a wsd that stops on its own (an uncaught exception) while maintenance runs: admin.sock answers ping with stopping — refused (unless --force)', async () => {
    const s = await stubbed();
    // systemd did not start this stop: it still says active, and only admin.sock's ping tells (stopping: true + the rows)
    const w = await fakeWsd(s, () => ({ version: 'x', maintenance: [SHRINK] }));
    await w.pingOnly();
    const r = await s.run([s.build], { STUB_WSD_STATE: 'active' });
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/wsd is stopping and waits for volume maintenance/);
    expect(r.out).toMatch(/#7 volume_shrink since 2026-10-01T12:00:00\.000Z/);
    expect(r.out).toMatch(/--force/);
    expect(w.pings()).toBe(1);
    expect(s.calls().filter((c) => /^(docker|chown|systemctl)/.test(c))).toEqual([]);
    expect(fs.existsSync(path.join(s.root, 'host', 'opt', 'releases'))).toBe(false);
    await w.close();
    // a row still waiting for its lock is maintenance too (wsd calls it off, but only once it gets the lock)
    const q = await fakeWsd(s, () => ({ version: 'x', maintenance: [{ ...SHRINK, running: false }] }));
    await q.pingOnly();
    expect((await s.run([s.build])).code).toBe(1);
    await q.close();
    // stopping with nothing to wait for: it exits in a moment, and the release goes on
    const idle = await fakeWsd(s, () => ({ version: 'x', maintenance: [] }));
    await idle.pingOnly();
    const ok = await s.run([s.build], { STUB_WSD_STATE: 'active' });
    expect(ok.code, ok.out).toBe(0);
    expect(ok.out).toMatch(/wsd is stopping \(no volume maintenance to wait for\)/);
    await idle.close();
    // the operator's override
    const busy = await fakeWsd(s, () => ({ version: 'x', maintenance: [SHRINK] }));
    await busy.pingOnly();
    const forced = await s.run(['--force', '--rollback', '0.1.0-abc1234'], { STUB_WSD_STATE: 'active' });
    expect(forced.code, forced.out).toBe(0);
    expect(busy.pings()).toBe(0);
  });

  it('wsd\'s socket does not answer: only "inactive" or "failed" mean it is not running; any other state refuses (unless --force)', async () => {
    const s = await stubbed();
    expect((await s.run([s.build])).code).toBe(0); // installed (inactive: not running)
    // an older wsd that closes admin.sock while it waits, one that is starting, one that hangs: never restarted blindly
    for (const state of ['active', 'activating', 'deactivating', 'reloading', 'refreshing', 'maintenance', 'none']) {
      const before = s.calls().length;
      const r = await s.run(['--rollback', '0.1.0-abc1234'], { STUB_WSD_STATE: state });
      expect(r.code, `${state}: ${r.out}`).toBe(1);
      expect(r.out, state).toMatch(new RegExp(`systemd says it is ${state === 'none' ? 'in an unknown state' : state}`));
      expect(r.out, state).toMatch(/journalctl -u halugraph-wsd/);
      expect(r.out, state).toMatch(/--force/);
      expect(s.calls().slice(before).filter((c) => /^systemctl (daemon-reload|restart)/.test(c)), state).toEqual([]);
    }
    for (const state of ['inactive', 'failed']) {
      const r = await s.run(['--rollback', '0.1.0-abc1234'], { STUB_WSD_STATE: state });
      expect(r.code, `${state}: ${r.out}`).toBe(0);
      expect(r.out).toMatch(/wsd is not running/);
    }
    // a socket file nobody listens on (a wsd killed with SIGKILL leaves it) is "does not answer" as well
    const elsewhere = path.join(path.dirname(s.wsdSocket), 'gone.sock');
    const stale = net.createServer();
    await new Promise<void>((r) => stale.listen(elsewhere, () => r()));
    await fsp.rename(elsewhere, s.wsdSocket); // the close below cannot unlink it any more
    await new Promise<void>((r) => stale.close(() => r()));
    expect(fs.lstatSync(s.wsdSocket).isSocket()).toBe(true);
    const refused = await s.run(['--rollback', '0.1.0-abc1234'], { STUB_WSD_STATE: 'active' });
    expect(refused.code, refused.out).toBe(1);
    expect(refused.out).toMatch(/systemd says it is active/);
    const forced = await s.run(['--force', '--rollback', '0.1.0-abc1234'], { STUB_WSD_STATE: 'active' });
    expect(forced.code, forced.out).toBe(0);
  });

  it('usage', async () => {
    const s = await stubbed();
    const help = await s.run(['--help']);
    expect(help.code).toBe(0);
    expect(help.out).toMatch(/release\.sh \[--force\] \[--no-downloads\] <dir>/);
    expect(help.out).toMatch(/--force/);
    expect(help.out).toMatch(/--no-downloads: release without the desktop packages/);
    expect(help.out).toMatch(/release\.sh --og <name> +take the editor screenshot of an installed release again/);
    expect((await s.run([])).code).toBe(2);
    expect((await s.run(['--bogus'])).code).toBe(2);
  });
});

describe.skipIf(LINUX_ONLY)('release.sh --rollback to a release that caps the uplink through an IFB (spec §13.4, §13.9; stubs, Linux only: cloud mode is Linux-only (spec §13))', () => {
  /** Two releases, abc1234 then def5678 (current); abc1234's bundle names the IFB (`hlgup<n>`) when `ifb`. */
  async function twoReleases(ifb: boolean): Promise<Stubbed> {
    const s = await stubbed();
    expect((await s.run([s.build])).code).toBe(0);
    await commit(s, 'def5678');
    expect((await s.run([s.build])).code).toBe(0);
    if (ifb) {
      await fsp.writeFile(path.join(releasesOf(s), '0.1.0-abc1234', 'dist', 'server', 'cloud.mjs'), `// an IFB-era bundle\nfunction workspaceIfbName(seq) {\n  return \`${IFB_BUNDLE_MARK}\${seq}\`;\n}\n`);
    }
    expect(currentOf(s)).toBe('0.1.0-def5678');
    return s;
  }
  const etc = (s: Stubbed, name: string) => path.join(s.root, 'host', 'etc', name);
  /** The shipped cloud.yaml (its caps as `limits: { …, net_down_mbit: 100, net_up_mbit: 20 }` over two lines), its ACL moved. */
  const shipped = (acl: string) => {
    const text = read('cloud.yaml').replace('acl: /etc/halugraph/acl.yaml', `acl: ${acl}`);
    expect(text).toContain(`acl: ${acl}\n`);
    return text;
  };
  /** The rollback is refused for `why`: nothing is switched, wsd is not asked, nothing restarts. */
  async function refused(s: Stubbed, why: string): Promise<void> {
    const before = s.calls().length;
    const r = await s.run(['--rollback', '0.1.0-abc1234']);
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain('release: 0.1.0-abc1234 caps the uplink through an IFB device');
    expect(r.out).toContain(why);
    expect(r.out).toMatch(/nothing was switched/);
    expect(currentOf(s)).toBe('0.1.0-def5678');
    const calls = s.calls().slice(before);
    // after the target's own doctor accepted the configuration; before wsd is asked about maintenance or anything restarts
    expect(calls.filter((c) => c.startsWith('doctor '))).toHaveLength(1);
    expect(calls.filter((c) => c.startsWith('systemctl'))).toEqual([]);
  }
  /** The rollback goes on (then `current` is put back for the next case). */
  async function goesOn(s: Stubbed): Promise<void> {
    const r = await s.run(['--rollback', '0.1.0-abc1234']);
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain('caps the uplink through an IFB');
    expect(currentOf(s)).toBe('0.1.0-abc1234');
    const current = path.join(s.root, 'host', 'opt', 'current');
    await fsp.rm(current);
    await fsp.symlink(path.join(releasesOf(s), '0.1.0-def5678'), current);
  }

  it('refused while limits.net_up_mbit is set (the shipped cloud.yaml, flow style over two lines; block style); limits_max\'s alone or a comment goes on', async () => {
    const s = await twoReleases(true);
    const acl = etc(s, 'acl.yaml');
    await fsp.writeFile(etc(s, 'cloud.yaml'), shipped(acl));
    await refused(s, `Remove net_up_mbit from limits in ${etc(s, 'cloud.yaml')} first`);
    await fsp.writeFile(etc(s, 'cloud.yaml'), 'public_url: https://halugraph.example\nlimits:\n  cpus: 4\n  net_up_mbit: 20     # the owner\'s cap\nlimits_max:\n  net_up_mbit: 500\n');
    await refused(s, `Remove net_up_mbit from limits in ${etc(s, 'cloud.yaml')} first`);
    // the shipped file without the cap in limits: limits_max's net_up_mbit (its continuation line) is no cap
    const without = shipped(acl).replace(', net_up_mbit: 20 }', ' }');
    expect(without).not.toBe(shipped(acl));
    expect(without).toMatch(/^limits_max:[^\n]*\n[^\n]*net_up_mbit: 500 }$/m);
    await fsp.writeFile(etc(s, 'cloud.yaml'), without);
    await goesOn(s);
    // only as comments
    await fsp.writeFile(etc(s, 'cloud.yaml'), 'public_url: https://halugraph.example\nlimits:     { cpus: 4, net_down_mbit: 100 }   # net_up_mbit: 20 after the release\n# net_up_mbit: 20\nlimits_max: { net_up_mbit: 500 }\n');
    await goesOn(s);
  });

  it('refused while an ACL entry sets net_up_mbit — the ACL cloud.yaml names (quoted too), else the default; an ACL it cannot read refuses as well', async () => {
    const s = await twoReleases(true);
    const users = etc(s, 'users.yaml');
    const withOverride = `${read('acl.yaml')}  - github: uploader\n    net_up_mbit: 30      # one user's uplink\n`;
    await fsp.writeFile(users, withOverride);
    await fsp.writeFile(etc(s, 'cloud.yaml'), `public_url: https://halugraph.example\nacl: ${users}\nlimits: { net_down_mbit: 100 }\n`);
    await refused(s, `Remove net_up_mbit from ${users} first`);
    // both: named together
    await fsp.writeFile(etc(s, 'cloud.yaml'), `public_url: https://halugraph.example\nacl: "${users}"   # quoted\nlimits: { net_down_mbit: 100, net_up_mbit: 20 }\n`);
    await refused(s, `Remove net_up_mbit from limits in ${etc(s, 'cloud.yaml')} and ${users} first`);
    // no acl: key — the default ACL
    await fsp.writeFile(etc(s, 'acl.yaml'), withOverride);
    await fsp.writeFile(etc(s, 'cloud.yaml'), 'public_url: https://halugraph.example\nlimits: { net_down_mbit: 100 }\n');
    await refused(s, `Remove net_up_mbit from ${etc(s, 'acl.yaml')} first`);
    // an ACL that cannot be read (here: none) is never taken as one without the override
    await fsp.writeFile(etc(s, 'cloud.yaml'), `public_url: https://halugraph.example\nacl: ${etc(s, 'missing.yaml')}\n`);
    await refused(s, `cannot read the ACL ${etc(s, 'missing.yaml')}`);
    // the override commented out: goes on
    await fsp.writeFile(etc(s, 'cloud.yaml'), `public_url: https://halugraph.example\nacl: ${users}\nlimits: { net_down_mbit: 100 }\n`);
    await fsp.writeFile(users, `${read('acl.yaml')}  - github: uploader\n    # net_up_mbit: 30\n`);
    await goesOn(s);
  });

  it('a target whose bundle does not name the IFB goes on with net_up_mbit set (cloud.yaml and the ACL)', async () => {
    const s = await twoReleases(false);
    await fsp.writeFile(etc(s, 'acl.yaml'), `${read('acl.yaml')}  - github: uploader\n    net_up_mbit: 30\n`);
    await fsp.writeFile(etc(s, 'cloud.yaml'), shipped(etc(s, 'acl.yaml')));
    await goesOn(s);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// *(installers)* release.sh step 1: the desktop packages (spec §14.9, §13.9 Releases, §13.14 Downloads)
// ---------------------------------------------------------------------------------------------------------------

/** The refusal of release.sh step 1 for `dist/downloads/` (the plan's words; spec §14.9). */
const downloadsRefusal = (reason: string) => `release: dist/downloads/ would be refused: ${reason} — run npm run package and npm run sign-release (DEPLOY.md)\n`;

describe('release.sh and the desktop packages (static)', () => {
  it("checks through the build's launcher, never by running dist/server/cloud.mjs (a module: run directly it does nothing and exits 0)", () => {
    const text = read('release.sh');
    expect(text).toContain('"$NODE" "$1/bin/halugraph-cloud.js" downloads --check "$_dl" --release "$2"');
    expect(text).not.toMatch(/"\$NODE"[^\n]*cloud\.mjs/);
    // the check runs before anything is copied or built, and only for a new release
    expect(text.indexOf('check_downloads "$src" "$name"')).toBeGreaterThan(text.indexOf('# 1. the build is complete'));
    expect(text.indexOf('check_downloads "$src" "$name"')).toBeLessThan(text.indexOf('# 2. copy'));
  });

  it('the header names the check and the opt-out; the spec, DEPLOY.md and the runbook name the same command', () => {
    const text = read('release.sh');
    const header = text.slice(0, text.indexOf('\nset -eu\n')).replace(/\n#\s*/g, ' ').replace(/\s+/g, ' ');
    expect(header).toContain('dist/downloads/');
    expect(header).toContain('halugraph-cloud downloads --check');
    expect(header).toContain('--no-downloads');
    const deploy = fs.readFileSync(path.join(REPO, 'DEPLOY.md'), 'utf8').replace(/\s+/g, ' ');
    const runbook = read('README.md').replace(/\s+/g, ' ');
    const spec = SPEC.replace(/\s+/g, ' ');
    for (const [name, doc] of [['spec', spec], ['DEPLOY.md', deploy], ['runbook', runbook]] as const) {
      expect(doc, name).toContain('--no-downloads');
      expect(doc, name).toContain('downloads --check');
      expect(doc, name).not.toMatch(/node [^ ]*dist\/server\/cloud\.mjs downloads/);
    }
    expect(spec).toContain('dist/downloads/ would be refused: <reason> — run npm run package and npm run sign-release (DEPLOY.md)');
  });
});

describe.skipIf(LINUX_ONLY)('release.sh and the desktop packages, against stubs (cloud mode is Linux-only (spec §13))', () => {
  it("passes a complete, signed set: the build's own check runs with the release name before anything is copied, its line is printed, and dist/downloads/ is part of the release", async () => {
    const s = await stubbed();
    const r = await s.run([s.build]);
    expect(r.code, r.out).toBe(0);
    const calls = s.calls();
    const check = calls.findIndex((c) => c.startsWith('downloads '));
    expect(calls[check]).toBe(`downloads ${s.build}/bin/halugraph-cloud.js --check ${s.build}/dist/downloads --release 0.1.0-abc1234`);
    expect(check).toBeLessThan(calls.findIndex((c) => c.startsWith('docker build')));
    expect(check).toBeLessThan(calls.findIndex((c) => c.startsWith('systemctl')));
    // under the host's time limit (timeout's arguments as the stub logs them)
    expect(calls[check - 1]).toMatch(/^timeout 120 /);
    expect(r.out).toContain('release: downloads: ok — 0.1.0-abc1234, seq 1791012345, key 0123456789abcdef, ');
    const copied = path.join(releasesOf(s), '0.1.0-abc1234', 'dist', 'downloads');
    expect(fs.readdirSync(copied).sort()).toEqual(['latest.json', 'latest.json.sig', ...STUB_RELEASE_FILES.map(([, n]) => n)].sort());
  });

  it('refuses a build without latest.json, without its signature, or without a file it names — in step 1, before docker or systemctl, nothing copied', async () => {
    const s = await stubbed();
    const dl = path.join(s.build, 'dist', 'downloads');
    const nothingHappened = () => {
      expect(s.calls().filter((c) => /^(docker|systemctl|downloads)/.test(c))).toEqual([]);
      expect(fs.existsSync(releasesOf(s))).toBe(false);
    };
    await fsp.rm(path.join(dl, 'halugraph-0.1.0-abc1234-macos.tar.gz'));
    const noFile = await s.run([s.build]);
    expect(noFile.code).toBe(1);
    expect(noFile.out).toContain(downloadsRefusal('dist/downloads/halugraph-0.1.0-abc1234-macos.tar.gz is missing (latest.json names it)'));
    await fsp.rm(path.join(dl, 'latest.json.sig'));
    const unsigned = await s.run([s.build]);
    expect(unsigned.code).toBe(1);
    expect(unsigned.out).toContain(downloadsRefusal('latest.json is not signed (no dist/downloads/latest.json.sig)'));
    await fsp.rm(dl, { recursive: true });
    const none = await s.run([s.build]);
    expect(none.code).toBe(1);
    expect(none.out).toContain(downloadsRefusal('there is no dist/downloads/latest.json'));
    nothingHappened();
  });

  it('refuses a manifest it cannot read, or one that names a path instead of a file — before the check runs', async () => {
    const s = await stubbed();
    const manifest = path.join(s.build, 'dist', 'downloads', 'latest.json');
    await fsp.writeFile(manifest, '{"schema":1,"files":[');
    const broken = await s.run([s.build]);
    expect(broken.code).toBe(1);
    expect(broken.out).toContain(downloadsRefusal('latest.json is not JSON'));
    await fsp.writeFile(manifest, JSON.stringify({ schema: 1, files: [{ kind: 'linux', name: '../../package.json' }] }));
    const escaped = await s.run([s.build]);
    expect(escaped.code).toBe(1);
    expect(escaped.out).toContain(downloadsRefusal('latest.json names a file that is not a plain name'));
    await fsp.writeFile(manifest, JSON.stringify({ schema: 1, release: '0.1.0-abc1234' }));
    const noFiles = await s.run([s.build]);
    expect(noFiles.code).toBe(1);
    expect(noFiles.out).toContain(downloadsRefusal('latest.json lists no files'));
    expect(s.calls().filter((c) => /^(docker|systemctl|downloads)/.test(c))).toEqual([]);
  });

  it("stops on the check's refusal with its reason, and also when the check answers nothing or is not there (an older halugraph-cloud) — current never changes", async () => {
    const s = await stubbed();
    const refused = await s.run([s.build], { STUB_DOWNLOADS: 'refused:signed with an unknown key 0123456789abcdef' });
    expect(refused.code).toBe(1);
    expect(refused.out).toContain(downloadsRefusal('signed with an unknown key 0123456789abcdef'));
    // exit 0 without its "downloads: ok" line is no pass
    const silent = await s.run([s.build], { STUB_DOWNLOADS: 'silent' });
    expect(silent.code).toBe(1);
    expect(silent.out).toContain(downloadsRefusal('its check did not answer ()'));
    const usage = await s.run([s.build], { STUB_DOWNLOADS: 'usage' });
    expect(usage.code).toBe(1);
    expect(usage.out).toContain(downloadsRefusal('its check did not answer (halugraph-cloud: unknown subcommand "downloads")'));
    // an ok line is no pass without exit 0 either
    const crash = await s.run([s.build], { STUB_DOWNLOADS: 'crash' });
    expect(crash.code).toBe(1);
    expect(crash.out).toContain(downloadsRefusal('its check did not answer (downloads: ok — 0.1.0-abc1234)'));
    expect(s.calls().filter((c) => c.startsWith('downloads '))).toHaveLength(4);
    expect(s.calls().filter((c) => /^(docker|systemctl)/.test(c))).toEqual([]);
    expect(fs.existsSync(releasesOf(s))).toBe(false);
    expect(fs.existsSync(path.join(s.root, 'host', 'opt', 'current'))).toBe(false);
  });

  it("--no-downloads: the owner's way past the check — no check, dist/downloads/ is not copied (also when present), and it says so; also with --force, in either order", async () => {
    const s = await stubbed();
    await fsp.rm(path.join(s.build, 'dist', 'downloads', 'latest.json.sig'));
    const r = await s.run(['--no-downloads', s.build]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('release: --no-downloads: this release has no desktop packages — dist/downloads/ is not copied; halugraph.com shows no downloads (the gateway logs "gateway: no downloads", doctor\'s downloads row warns)\n');
    expect(s.calls().filter((c) => c.startsWith('downloads '))).toEqual([]);
    const dest = path.join(releasesOf(s), '0.1.0-abc1234');
    expect(fs.existsSync(path.join(dest, 'dist', 'downloads'))).toBe(false);
    expect(fs.existsSync(path.join(dest, 'dist', 'server', 'cloud.mjs'))).toBe(true);
    expect(currentOf(s)).toBe('0.1.0-abc1234');
    // no downloads folder at all, and --force before or after it
    await fsp.rm(path.join(s.build, 'dist', 'downloads'), { recursive: true });
    await commit(s, 'bbbbbbb');
    expect((await s.run(['--force', '--no-downloads', s.build])).code).toBe(0);
    await commit(s, 'ccccccc');
    expect((await s.run(['--no-downloads', '--force', s.build])).code).toBe(0);
    expect(currentOf(s)).toBe('0.1.0-ccccccc');
    expect(fs.existsSync(path.join(releasesOf(s), '0.1.0-ccccccc', 'dist', 'downloads'))).toBe(false);
  });

  it('--no-downloads goes with a new release only: with --rollback or --og it is refused before anything happens', async () => {
    const s = await stubbed();
    expect((await s.run([s.build])).code).toBe(0);
    for (const args of [['--no-downloads', '--rollback', '0.1.0-abc1234'], ['--no-downloads', '--og', '0.1.0-abc1234']]) {
      const r = await s.run(args);
      expect(r.code, args.join(' ')).toBe(1);
      expect(r.out).toContain('release: --no-downloads goes with a new release only (release.sh --no-downloads <dir>)\n');
    }
  });

  it('--rollback checks no downloads: each release keeps and serves its own dist/downloads/ (or none)', async () => {
    const s = await stubbed();
    expect((await s.run([s.build])).code).toBe(0);
    await commit(s, 'bbbbbbb');
    expect((await s.run(['--no-downloads', s.build])).code).toBe(0);
    const before = s.calls().length;
    const r = await s.run(['--rollback', '0.1.0-abc1234']);
    expect(r.code, r.out).toBe(0);
    expect(s.calls().slice(before).filter((c) => c.startsWith('downloads '))).toEqual([]);
    expect(fs.existsSync(path.join(releasesOf(s), '0.1.0-abc1234', 'dist', 'downloads', 'latest.json.sig'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// release.sh step 4b: the editor screenshot (spec §13.14), and release.sh --og <name>
// ---------------------------------------------------------------------------------------------------------------

/** The PNG caps of release.sh (`og_png_ok`): 4 MiB for editor.png, 8 MiB for editor@2x.png. */
const OG_CAP = { 1: 4 * MIB, 2: 8 * MIB } as const;
const releasesOf = (s: Stubbed) => path.join(s.root, 'host', 'opt', 'releases');
const ogOf = (s: Stubbed, name: string) => path.join(releasesOf(s), name, 'og');
const currentOf = (s: Stubbed) => path.basename(fs.readlinkSync(path.join(s.root, 'host', 'opt', 'current')));
const same = (a: string, b: string) => fs.readFileSync(a).equals(fs.readFileSync(b));
const ogRuns = (calls: string[]) => calls.filter((c) => /^docker run .*og-shot\.mjs/.test(c));
/** The next build is commit `sha` (release 0.1.0-<sha>). */
const commit = (s: Stubbed, sha: string) => fsp.writeFile(path.join(s.build, 'dist', 'build-info.json'), `{"version": "0.1.0", "commit": "${sha}", "dirty": false}\n`);
/** What the rm stub saw in the `.og` work folders it removed: `{ file: '1/png', bytes }`. */
const workFiles = (calls: string[]) =>
  calls.flatMap((c) => {
    const m = /^og-work (\d+) (.+)$/.exec(c);
    return m ? [{ file: m[2], bytes: Number(m[1]) }] : [];
  });
/** The shell function `name` of release.sh, its body's logical lines (continuations joined). */
function shellFunction(text: string, name: string): string[] {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l === `${name}() {`);
  expect(start, `${name}() in release.sh`).toBeGreaterThan(0);
  const end = lines.findIndex((l, i) => i > start && l === '}');
  return lines
    .slice(start + 1, end)
    .join('\n')
    .replace(/\\\n\s*/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}

describe('release.sh step 4b (static): nothing in the screenshot step can stop a release', () => {
  it('every install / chown / chmod / cp / mv / rm / docker / printf > line of og_step, its helpers and og_fallback ends in || return 1 or || true', () => {
    const text = read('release.sh');
    const names = [...text.matchAll(/^(og_[a-z_0-9]+)\(\) \{$/gm)].map((m) => m[1]);
    // og_step, og_capture's caller (og_shoot), og_fallback and their helpers
    expect(names).toEqual(expect.arrayContaining(['og_capture', 'og_png_ok', 'og_step', 'og_shoot', 'og_fallback', 'og_copy_previous', 'og_finish']));
    const risky = /(^|[\s;&|({])(install|chown|chmod|cp|mv|rm|docker)\s|(^|[\s;&|({])printf\b.*>/;
    let checked = 0;
    for (const name of names.filter((n) => n !== 'og_capture')) {
      for (const line of shellFunction(text, name)) {
        if (!risky.test(line)) continue;
        checked++;
        expect(line, `${name}: ${line}`).toMatch(/\|\| (return 1|true)$/);
      }
    }
    expect(checked).toBeGreaterThanOrEqual(20);
    // the step is called so that errexit is off inside it, and a failure falls back; only a failed og/source stops
    expect(text).toContain('og_step "$candidate" "$tmp" "$tmp/og" || og_fallback "$tmp/og" "$previous" || die ');
    // og_capture as spec §13.14 writes it: stdout capped into png, stderr capped into log, the status kept
    expect(shellFunction(text, 'og_capture')).toContain('{ { "$@" 2>&1 1>&3 3>&-; echo $? >"$_d/status"; } | head -c 65536 >"$_d/log"; } 3>&1 | head -c "$_cap" >"$_d/png"');
    // the host's limits (300 s / 180 s), og-shot's own 30 s below them; the image's paths
    expect(text).toMatch(/^OG_LIMIT_1=300$/m);
    expect(text).toMatch(/^OG_LIMIT_2=180$/m);
    // og-shot's own --timeout-ms: 30 s below the host's limit there (270 000 / 150 000 ms; the 3 s of the stubs halve)
    expect(shellFunction(text, 'og_shoot')).toContain('if [ "$_og_limit" -gt 60 ]; then _og_ms=$(((_og_limit - 30) * 1000)); else _og_ms=$((_og_limit * 500)); fi');
  });

  it('the progress line names the worst case: both runs to their host limit plus timeout\'s 30 s kill grace each — and the spec and the runbook quote it', () => {
    const text = read('release.sh');
    const limit = (n: 1 | 2) => Number(new RegExp(`^OG_LIMIT_${n}=(\\d+)$`, 'm').exec(text)![1]);
    // og_shoot runs `timeout -k 30 <limit>` once per scale, one after the other
    expect(shellFunction(text, 'og_shoot').join('\n')).toContain('timeout -k 30 "$_og_limit" docker run');
    const minutes = Math.ceil((limit(1) + 30 + limit(2) + 30) / 60);
    expect(minutes).toBe(9);
    const line = `release: og: taking the editor screenshot (up to ${minutes} min)`;
    expect(shellFunction(text, 'og_step')).toContain(`echo "${line}"`);
    expect(specSection('13.14')).toContain(line);
    expect(read('README.md')).toContain(line);
  });
});

describe.skipIf(LINUX_ONLY)('release.sh step 4b: the editor screenshot against stubs (spec §13.14; cloud mode is Linux-only (spec §13))', () => {
  it('takes both scales after the smoke and before the tag, each in a locked-down container with one read-only mount under a host time limit, and installs the pictures', async () => {
    const s = await stubbed();
    const r = await s.run([s.build]);
    expect(r.code, r.out).toBe(0);
    const calls = s.calls();
    const runs = calls.flatMap((c, i) => (c.startsWith('docker run') ? [i] : []));
    expect(runs).toHaveLength(3);
    const [smoke, one, two] = runs;
    expect(calls[smoke]).not.toContain('og-shot.mjs'); // the first docker run is still the smoke
    const tag = calls.findIndex((c) => c.startsWith('docker tag'));
    expect(smoke).toBeLessThan(one);
    expect(one).toBeLessThan(two);
    expect(two).toBeLessThan(tag);
    const partial = path.join(releasesOf(s), '.0.1.0-abc1234.partial');
    for (const [scale, i] of [[1, one], [2, two]] as const) {
      const c = calls[i];
      expect(c).toContain('--runtime runc --init --network none --read-only --tmpfs /tmp:rw,nosuid,nodev,size=512m --shm-size 256m --user 65534:65534 --cap-drop ALL --security-opt no-new-privileges=true --pids-limit 1024 --memory 2g --env HOME=/tmp ');
      expect(c.match(/ --mount /g)).toHaveLength(1);
      expect(c).toContain(` --mount type=bind,source=${partial}/deploy/workspace/og-shot.mjs,target=/og/og-shot.mjs,readonly `);
      expect(c).not.toMatch(/ (-v|--volume)[ =]/);
      expect(c).toMatch(new RegExp(` halugraph-workspace:candidate-0\\.1\\.0-abc1234 node /og/og-shot\\.mjs --stdout --scale ${scale} --timeout-ms \\d+ --halugraph /opt/halugraph/bin/halugraph\\.js --playwright /usr/local/lib/node_modules/@playwright/test$`));
      // named (Docker refuses a + in a name: the script's pid, not the release name), removed by name before and after
      const name = new RegExp(`--name (hlg-og-\\d+-${scale}) `).exec(c)?.[1];
      expect(name, c).toBeDefined();
      expect(calls[i - 2]).toBe(`docker rm -f ${name}`);
      expect(calls[i - 1]).toBe('timeout -k 30 3 docker run'); // the host's limit (3 s here, 300 / 180 s on ornio)
      expect(calls[i + 1]).toBe(`docker rm -f ${name}`);
    }
    const og = ogOf(s, '0.1.0-abc1234');
    expect(fs.readdirSync(og).sort()).toEqual(['editor.png', 'editor@2x.png', 'shot.json', 'source']);
    expect(same(path.join(og, 'editor.png'), path.join(s.og, 'shot-1.png'))).toBe(true);
    expect(same(path.join(og, 'editor@2x.png'), path.join(s.og, 'shot-2.png'))).toBe(true);
    expect(fs.readFileSync(path.join(og, 'source'), 'utf8')).toBe('shot\n');
    // the scale-1 facts line, printable ASCII only (the ESC byte is gone)
    expect(fs.readFileSync(path.join(og, 'shot.json'), 'utf8')).toBe('{"scale":1,"fonts":[{"family":"DejaVu Sans","glyphs":72}],"x":"[31m"}\n');
    // root-owned (chown is a stub here), 0644 in a 0755 folder
    expect(calls).toContain(`chown -R root:root ${partial}/og`);
    expect(fs.statSync(og).mode & 0o777).toBe(0o755);
    for (const f of fs.readdirSync(og)) expect(fs.statSync(path.join(og, f)).mode & 0o777, f).toBe(0o644);
    // no work or partial folder left
    expect(fs.readdirSync(releasesOf(s))).toEqual(['0.1.0-abc1234']);
    expect(r.out).toContain('release: og: taking the editor screenshot (up to 9 min)\n');
    expect(r.out).toContain(`release: og: editor screenshot taken (${fs.statSync(path.join(og, 'editor.png')).size} bytes)\n`);
    // each container's log, printable (ESC → ?)
    expect(r.out).toContain('release: og: og-shot: facts {"scale":2,"fonts":[{"family":"DejaVu Sans","glyphs":72}],"x":"?[31m"}\n');
    expect(r.out).not.toMatch(/warning/);
    expect(currentOf(s)).toBe('0.1.0-abc1234');
  });

  it('a picture past 300 000 bytes is installed with the WhatsApp warning', async () => {
    const s = await stubbed();
    const r = await s.run([s.build], { STUB_OG_PNG_1: path.join(s.og, 'heavy-1.png') });
    expect(r.code, r.out).toBe(0);
    const size = fs.statSync(path.join(s.og, 'heavy-1.png')).size;
    expect(same(path.join(ogOf(s, '0.1.0-abc1234'), 'editor.png'), path.join(s.og, 'heavy-1.png'))).toBe(true);
    expect(r.out).toContain(`release: og: warning: the picture is ${size} bytes; WhatsApp shows no picture above about 300 KB\n`);
  });

  it('only the 2× shot fails: the 1× picture is installed, no editor@2x.png, a warning, source shot', async () => {
    const s = await stubbed();
    const r = await s.run([s.build], { STUB_OG_MODE_2: 'small' });
    expect(r.code, r.out).toBe(0);
    const og = ogOf(s, '0.1.0-abc1234');
    expect(fs.readdirSync(og).sort()).toEqual(['editor.png', 'shot.json', 'source']);
    expect(fs.readFileSync(path.join(og, 'source'), 'utf8')).toBe('shot\n');
    expect(r.out).toContain('release: og: warning: no 2× picture — the landing page uses the 1200 × 630 one\n');
    expect(r.out).toMatch(/release: og: editor screenshot taken/);
  });

  it('the first release whose shot fails: no picture (source none), says so, and is installed and switched (exit 0); no 2× run', async () => {
    const s = await stubbed();
    const r = await s.run([s.build], { STUB_OG_EXIT_1: '1' });
    expect(r.code, r.out).toBe(0);
    const og = ogOf(s, '0.1.0-abc1234');
    expect(fs.readdirSync(og)).toEqual(['source']);
    expect(fs.readFileSync(path.join(og, 'source'), 'utf8')).toBe('none\n');
    expect(r.out).toContain('release: warning: the editor screenshot failed and no earlier release has one — link previews have no picture until a shot succeeds (release.sh --og 0.1.0-abc1234)\n');
    expect(r.out).not.toMatch(/editor screenshot taken/);
    expect(ogRuns(s.calls())).toHaveLength(1);
    expect(currentOf(s)).toBe('0.1.0-abc1234');
    expect(s.calls()).toContain('systemctl restart halugraph-gateway.service');
    expect(fs.readdirSync(releasesOf(s))).toEqual(['0.1.0-abc1234']);
  });

  it('a failed shot keeps the previous release\'s pictures, named by the release that took them — also through a chain', async () => {
    const s = await stubbed();
    expect((await s.run([s.build])).code).toBe(0); // A takes a shot
    await commit(s, 'bbbbbbb');
    const b = await s.run([s.build], { STUB_OG_EXIT_1: '1' });
    expect(b.code, b.out).toBe(0);
    const [a, bOg] = [ogOf(s, '0.1.0-abc1234'), ogOf(s, '0.1.0-bbbbbbb')];
    expect(fs.readdirSync(bOg).sort()).toEqual(['editor.png', 'editor@2x.png', 'shot.json', 'source']);
    for (const f of ['editor.png', 'editor@2x.png', 'shot.json']) expect(same(path.join(bOg, f), path.join(a, f)), f).toBe(true);
    expect(fs.readFileSync(path.join(bOg, 'source'), 'utf8')).toBe('previous 0.1.0-abc1234\n');
    expect(b.out).toContain('release: warning: the editor screenshot failed — link previews keep the picture of 0.1.0-abc1234\n');
    expect(currentOf(s)).toBe('0.1.0-bbbbbbb');
    // C fails too: the picture is still A's, and so is the name (not B, which only inherited it)
    await commit(s, 'ccccccc');
    const c = await s.run([s.build], { STUB_OG_MODE_1: 'text' });
    expect(c.code, c.out).toBe(0);
    expect(fs.readFileSync(path.join(ogOf(s, '0.1.0-ccccccc'), 'source'), 'utf8')).toBe('previous 0.1.0-abc1234\n');
    expect(same(path.join(ogOf(s, '0.1.0-ccccccc'), 'editor.png'), path.join(a, 'editor.png'))).toBe(true);
    expect(c.out).toContain('link previews keep the picture of 0.1.0-abc1234\n');
    expect(fs.readdirSync(releasesOf(s)).sort()).toEqual(['0.1.0-abc1234', '0.1.0-bbbbbbb', '0.1.0-ccccccc']);
  });

  it('refuses a wrong size, a non-PNG, an empty or oversize picture and a flooding stream — falls back, and never writes more than the cap', async () => {
    const s = await stubbed();
    expect((await s.run([s.build])).code).toBe(0);
    let n = 0;
    for (const mode of ['small', 'big', 'text', 'empty', 'flood-out']) {
      const sha = `${(++n).toString(16)}aaaaaa`;
      await commit(s, sha);
      const before = s.calls().length;
      const r = await s.run([s.build], { STUB_OG_MODE_1: mode });
      expect(r.code, `${mode}: ${r.out}`).toBe(0);
      expect(fs.readFileSync(path.join(ogOf(s, `0.1.0-${sha}`), 'source'), 'utf8'), mode).toBe('previous 0.1.0-abc1234\n');
      expect(same(path.join(ogOf(s, `0.1.0-${sha}`), 'editor.png'), path.join(s.og, 'shot-1.png')), mode).toBe(true);
      const calls = s.calls().slice(before);
      expect(ogRuns(calls), mode).toHaveLength(1); // no 2× run after a refused 1× picture
      const work = workFiles(calls);
      expect(work.map((w) => w.file).sort(), mode).toEqual(['1/log', '1/png', '1/status']);
      for (const w of work) expect(w.bytes, `${mode} ${w.file}`).toBeLessThanOrEqual(w.file.endsWith('png') ? OG_CAP[1] + 1 : 65536);
      if (mode === 'flood-out' || mode === 'big') expect(work.find((w) => w.file === '1/png')!.bytes, mode).toBe(OG_CAP[1] + 1);
    }
    expect(fs.readdirSync(releasesOf(s)).filter((f) => f.startsWith('.'))).toEqual([]);
  });

  it('a flooding stderr is cut at 64 KiB, and a valid picture on stdout is still accepted', async () => {
    const s = await stubbed();
    const r = await s.run([s.build], { STUB_OG_MODE_1: 'flood-err', STUB_OG_MODE_2: 'flood-err' });
    expect(r.code, r.out).toBe(0);
    const og = ogOf(s, '0.1.0-abc1234');
    expect(fs.readFileSync(path.join(og, 'source'), 'utf8')).toBe('shot\n');
    expect(same(path.join(og, 'editor@2x.png'), path.join(s.og, 'shot-2.png'))).toBe(true);
    const logs = workFiles(s.calls()).filter((w) => w.file.endsWith('/log'));
    expect(logs.map((w) => w.bytes)).toEqual([65536, 65536]);
    // the log's lines are printed made printable and cut to 300 characters
    for (const line of r.out.split('\n').filter((l) => l.startsWith('release: og: '))) expect(line.length, line.slice(0, 80)).toBeLessThanOrEqual('release: og: '.length + 300);
    expect(r.out).toContain(`release: og: ${'?'.repeat(300)}\n`);
  });

  it('a hanging container is ended by the host time limit, removed by name, and the release falls back and finishes', async () => {
    const s = await stubbed();
    const t0 = performance.now();
    const r = await s.run([s.build], { STUB_OG_MODE_1: 'hang' });
    expect(r.code, r.out).toBe(0);
    expect(performance.now() - t0).toBeLessThan(25_000);
    expect(fs.readFileSync(path.join(ogOf(s, '0.1.0-abc1234'), 'source'), 'utf8')).toBe('none\n');
    const calls = s.calls();
    const run = calls.findIndex((c) => /^docker run .*og-shot\.mjs/.test(c));
    const name = /--name (hlg-og-\d+-1) /.exec(calls[run])![1];
    expect(calls.slice(run + 1)).toContain(`docker rm -f ${name}`);
    expect(ogRuns(calls)).toHaveLength(1);
    expect(currentOf(s)).toBe('0.1.0-abc1234');
  });

  it('a failing chown inside the step falls back: the release installs and switches (exit 0), source none, no picture left', async () => {
    const s = await stubbed();
    const r = await s.run([s.build], { STUB_CHOWN_FAIL: 'og' });
    expect(r.code, r.out).toBe(0);
    expect(fs.readdirSync(ogOf(s, '0.1.0-abc1234'))).toEqual(['source']);
    expect(fs.readFileSync(path.join(ogOf(s, '0.1.0-abc1234'), 'source'), 'utf8')).toBe('none\n');
    expect(currentOf(s)).toBe('0.1.0-abc1234');
    expect(r.out).toMatch(/release: warning: the editor screenshot failed/);
    expect(fs.readdirSync(releasesOf(s))).toEqual(['0.1.0-abc1234']);
  });

  it('a failing cp of the previous picture (after a failed shot): source none, no half-copied picture, the release installs (exit 0)', async () => {
    const s = await stubbed();
    expect((await s.run([s.build])).code).toBe(0);
    await commit(s, 'bbbbbbb');
    const r = await s.run([s.build], { STUB_OG_EXIT_1: '1', STUB_CP_FAIL: 'og' });
    expect(r.code, r.out).toBe(0);
    expect(s.calls().some((c) => c.startsWith('cp ') && c.includes('/og/editor.png'))).toBe(true); // it was tried
    expect(fs.readdirSync(ogOf(s, '0.1.0-bbbbbbb'))).toEqual(['source']);
    expect(fs.readFileSync(path.join(ogOf(s, '0.1.0-bbbbbbb'), 'source'), 'utf8')).toBe('none\n');
    expect(r.out).toContain('release: warning: the editor screenshot failed and the picture of 0.1.0-abc1234 could not be copied — link previews have no picture until a shot succeeds (release.sh --og 0.1.0-bbbbbbb)\n');
    expect(currentOf(s)).toBe('0.1.0-bbbbbbb');
  });

  it('a failed smoke runs no screenshot container and leaves no release and no work folder', async () => {
    const s = await stubbed();
    const r = await s.run([s.build], { STUB_RUN_EXIT: '1' });
    expect(r.code).toBe(1);
    expect(s.calls().filter((c) => c.startsWith('docker run'))).toHaveLength(1);
    expect(fs.readdirSync(releasesOf(s))).toEqual(['.0.1.0-abc1234.partial']); // as before: a rerun replaces it
    expect(fs.existsSync(path.join(releasesOf(s), '.0.1.0-abc1234.og'))).toBe(false);
  });

  it('a build without deploy/workspace/og-shot.mjs is refused in step 1, before docker or systemctl', async () => {
    const s = await stubbed();
    await fsp.rm(path.join(s.build, 'deploy', 'workspace', 'og-shot.mjs'));
    const r = await s.run([s.build]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/deploy\/workspace\/og-shot\.mjs is missing/);
    expect(s.calls().filter((c) => /^(docker|systemctl)/.test(c))).toEqual([]);
  });

  it('--rollback runs no screenshot: each release keeps and serves its own og/', async () => {
    const s = await stubbed();
    expect((await s.run([s.build])).code).toBe(0);
    await commit(s, 'bbbbbbb');
    expect((await s.run([s.build], { STUB_OG_PNG_1: path.join(s.og, 'other-1.png') })).code).toBe(0);
    const before = s.calls().length;
    const back = await s.run(['--rollback', '0.1.0-abc1234']);
    expect(back.code, back.out).toBe(0);
    expect(s.calls().slice(before).filter((c) => c.startsWith('docker run'))).toEqual([]);
    expect(same(path.join(ogOf(s, '0.1.0-abc1234'), 'editor.png'), path.join(s.og, 'shot-1.png'))).toBe(true);
    expect(same(path.join(ogOf(s, '0.1.0-bbbbbbb'), 'editor.png'), path.join(s.og, 'other-1.png'))).toBe(true);
  });

  it('--og <name> takes the picture of an installed release again: the current one restarts only the gateway, an older one nothing; a failure changes nothing (exit 1)', async () => {
    const s = await stubbed();
    expect((await s.run([s.build])).code).toBe(0);
    const og = ogOf(s, '0.1.0-abc1234');
    // the current release: og/ replaced, then only the gateway restarts, then its health
    let before = s.calls().length;
    const again = await s.run(['--og', '0.1.0-abc1234'], { STUB_OG_PNG_1: path.join(s.og, 'other-1.png'), STUB_OG_PNG_2: path.join(s.og, 'other-2.png') });
    expect(again.code, again.out).toBe(0);
    let calls = s.calls().slice(before);
    expect(ogRuns(calls).map((c) => /--scale (\d)/.exec(c)![1])).toEqual(['1', '2']);
    expect(ogRuns(calls)[0]).toContain(' halugraph-workspace:0.1.0-abc1234 node /og/og-shot.mjs ');
    expect(ogRuns(calls)[0]).toContain(`source=${path.join(releasesOf(s), '0.1.0-abc1234')}/deploy/workspace/og-shot.mjs,`);
    expect(calls.filter((c) => c.startsWith('systemctl'))).toEqual(['systemctl restart halugraph-gateway.service']);
    expect(calls.findIndex((c) => c.startsWith('curl'))).toBeGreaterThan(calls.indexOf('systemctl restart halugraph-gateway.service'));
    expect(fs.readdirSync(og).sort()).toEqual(['editor.png', 'editor@2x.png', 'shot.json', 'source']);
    expect(same(path.join(og, 'editor.png'), path.join(s.og, 'other-1.png'))).toBe(true);
    expect(same(path.join(og, 'editor@2x.png'), path.join(s.og, 'other-2.png'))).toBe(true);
    expect(fs.readFileSync(path.join(og, 'source'), 'utf8')).toBe('shot\n');
    expect(fs.readdirSync(path.join(releasesOf(s), '0.1.0-abc1234')).sort()).toEqual(['bin', 'deploy', 'dist', 'og', 'package.json', 'templates']);
    expect(fs.readdirSync(releasesOf(s))).toEqual(['0.1.0-abc1234']);
    expect(again.out).toMatch(/release: og: editor screenshot taken/);
    // an older release: nothing restarts
    await commit(s, 'bbbbbbb');
    expect((await s.run([s.build])).code).toBe(0);
    before = s.calls().length;
    const older = await s.run(['--og', '0.1.0-abc1234']);
    expect(older.code, older.out).toBe(0);
    calls = s.calls().slice(before);
    expect(calls.filter((c) => c.startsWith('systemctl') || c.startsWith('curl'))).toEqual([]);
    expect(same(path.join(og, 'editor.png'), path.join(s.og, 'shot-1.png'))).toBe(true);
    // a failure: exit 1, og/ unchanged, nothing restarted, nothing left over
    const failures: Record<string, string>[] = [{ STUB_OG_EXIT_1: '1' }, { STUB_OG_MODE_1: 'small', STUB_OG_PNG_1: path.join(s.og, 'other-1.png') }, { STUB_CHOWN_FAIL: 'og', STUB_OG_PNG_1: path.join(s.og, 'other-1.png') }];
    for (const env of failures) {
      before = s.calls().length;
      const failed = await s.run(['--og', '0.1.0-bbbbbbb'], env);
      expect(failed.code, `${JSON.stringify(env)}: ${failed.out}`).toBe(1);
      expect(failed.out).toMatch(/the editor screenshot failed — .*0\.1\.0-bbbbbbb\/og is unchanged/);
      expect(same(path.join(ogOf(s, '0.1.0-bbbbbbb'), 'editor.png'), path.join(s.og, 'shot-1.png'))).toBe(true);
      expect(s.calls().slice(before).filter((c) => c.startsWith('systemctl'))).toEqual([]);
      expect(fs.readdirSync(path.join(releasesOf(s), '0.1.0-bbbbbbb')).sort()).toEqual(['bin', 'deploy', 'dist', 'og', 'package.json', 'templates']);
      expect(fs.readdirSync(releasesOf(s)).sort()).toEqual(['0.1.0-abc1234', '0.1.0-bbbbbbb']);
    }
  });

  it('--og refuses an invalid name, a missing release, a release without og-shot.mjs and a missing image — before any container', async () => {
    const s = await stubbed();
    expect((await s.run([s.build])).code).toBe(0);
    const before = s.calls().length;
    for (const [args, re] of [
      [['--og', '../0.1.0-abc1234'], /not a release name/],
      [['--og'], /usage: release\.sh --og/],
      [['--og', '0.1.0-fffffff'], /no release .*0\.1\.0-fffffff/],
    ] as const) {
      const r = await s.run([...args]);
      expect(r.code, args.join(' ')).toBe(1);
      expect(r.out, args.join(' ')).toMatch(re);
    }
    const notRoot = await s.run(['--og', '0.1.0-abc1234'], { STUB_UID: '1000' });
    expect(notRoot.out).toMatch(/run me as root/);
    const noImage = await s.run(['--og', '0.1.0-abc1234'], { STUB_IMAGE_EXIT: '1' });
    expect(noImage.code).toBe(1);
    expect(noImage.out).toMatch(/the image halugraph-workspace:0\.1\.0-abc1234 is gone/);
    await fsp.rm(path.join(releasesOf(s), '0.1.0-abc1234', 'deploy', 'workspace', 'og-shot.mjs'));
    const old = await s.run(['--og', '0.1.0-abc1234']);
    expect(old.code).toBe(1);
    expect(old.out).toMatch(/has no deploy\/workspace\/og-shot\.mjs/);
    expect(s.calls().slice(before).filter((c) => c.startsWith('docker run') || c.startsWith('systemctl'))).toEqual([]);
    expect(fs.readFileSync(path.join(ogOf(s, '0.1.0-abc1234'), 'source'), 'utf8')).toBe('shot\n');
  });
});

describe('the runbook on the editor screenshot and the public pages (deploy/ornio/README.md, spec §13.14)', () => {
  const text = read('README.md');
  const step = (n: string) => {
    const at = text.indexOf(`\n## ${n}. `);
    expect(at, `step ${n}`).toBeGreaterThan(0);
    return text.slice(at, text.indexOf('\n## ', at + 1));
  };

  it('step 7: what the release prints for the screenshot — each line as release.sh writes it — and how to take it again (--og)', () => {
    const script = read('release.sh');
    const quoted = [...step('7').matchAll(/^(release: (?:og|warning).*)$/gm)].map((m) => m[1].replace(/\s+#.*$/, ''));
    expect(quoted.length).toBeGreaterThanOrEqual(6);
    for (const q of quoted) {
      // the variable parts are written <…>; every literal part is in release.sh
      for (const part of q.split(/<[^>]+>/).map((p) => p.trim()).filter((p) => p.length > 3)) expect(script, q).toContain(part);
    }
    expect(quoted.some((q) => q.startsWith('release: og: taking the editor screenshot'))).toBe(true);
    expect(quoted.some((q) => q.startsWith('release: warning: the editor screenshot failed — link previews keep the picture of'))).toBe(true);
    expect(step('7')).toContain('sudo sh /opt/halugraph/current/deploy/ornio/release.sh --og <version>-<sha7>');
    // after a release, the previewers that do not refresh by themselves
    expect(step('7')).toMatch(/Sharing Debugger/);
    expect(step('7')).toMatch(/Post Inspector/);
  });

  it('step 8: /_/og/ is cached, the features that inject scripts are off, managed robots.txt is the owner\'s choice in both zones', () => {
    const s8 = step('8').replace(/\s+/g, ' '); // (prose wraps)
    expect(s8).toContain('starts_with(http.request.uri.path, "/_/og/")');
    for (const s of ["Web Analytics' automatic setup", 'Zaraz', 'JavaScript detections', 'managed robots.txt']) expect(s8, s).toContain(s);
    // the preview hosts' Disallow: /* outranks Cloudflare's Allow: /, so the setting is free in the preview zone too
    // (on ornio the public host's zone): no rule keeps it off there
    expect(s8).toMatch(/managed robots\.txt and its AI-crawler settings are the owner's choice in both zones/);
    expect(s8).toContain('Disallow: /*');
    expect(s8).not.toMatch(/keep managed robots\.txt \*\*off\*\*/);
  });

  it('step 10: the landing page, robots.txt, the picture and a preview host\'s robots.txt are checked read-only', () => {
    const block = runbookBlocks().find((b) => b.section.startsWith('10.') && /robots\.txt/.test(b.body));
    expect(block, 'a step 10 block with robots.txt').toBeDefined();
    expect(block!.body).not.toMatch(/^\s*sudo\s/m);
    for (const s of ['curl -sI https://halugraph.com/ ', 'curl -s https://halugraph.com/robots.txt', 'og:image', 'halugraph-preview.com/robots.txt']) expect(block!.body, s).toContain(s);
  });
});
