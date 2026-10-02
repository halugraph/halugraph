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
 *   wsd on its admin socket for the volume-maintenance gate (it asks with the real node, as on the host).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseAcl } from '../src/cloud/auth/acl';
import { runAclCli, type CliIo } from '../src/cloud/auth/cli';
import { verifyPasswordSync } from '../src/cloud/auth/passwords';
import { parseCloudConfig } from '../src/cloud/config';
import type { WsdCore } from '../src/cloud/wsd/core';
import { startWsd, type RunningWsd } from '../src/cloud/wsd/server';
import { removeTree, spawnNodeWatched } from '../src/server/testSpawn';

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
    const ranges = variant.filter((l) => /^\s*Require ip /.test(l)).flatMap((l) => l.trim().split(/\s+/).slice(2));
    expect(ranges).toEqual([
      '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18',
      '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
      '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
      '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32',
    ]);
    const text = variant.join('\n');
    expect(text).toMatch(/<Location \/>\n(\s*Require ip [^\n]+\n)+\s*<\/Location>/);
    expect(text).not.toMatch(/Require (all granted|valid-user)/);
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
  it('the units are exactly the five of the spec', () => {
    expect(fs.readdirSync(path.join(DEPLOY, 'systemd')).sort()).toEqual([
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

  it('both manual checklists try a real New project → Template → haluworld (only production clones it from GitHub)', () => {
    const text = read('README.md');
    const checklists = [...text.matchAll(/\*\*(?:Manual checklist|Checklist)\*\*[^\n]*\n\n((?:- \[ \][^\n]*\n(?: {6}[^\n]*\n)*)+)/g)].map((m) => m[1].replace(/\s+/g, ' '));
    expect(checklists).toHaveLength(2);
    for (const list of checklists) {
      expect(list).toMatch(/New project → Template → haluworld/);
      expect(list).toMatch(/`git remote` prints nothing/);
      expect(list).toMatch(/the first Push asks where to send it/);
    }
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
    for (const cmd of ['docker image inspect', 'nodejs.org/dist/index.json', 'SHASUMS256.txt', 'npm view @anthropic-ai/claude-code version', 'npm view @openai/codex version', 'npm view @playwright/test version', 'install --dry-run chromium firefox webkit']) {
      expect(text, cmd).toContain(cmd);
    }
    // the next rsync of a build would bring UNSET back: the values go into the repository
    expect(text).toMatch(/commit/i);
  });

  it('makes /srv/halugraph and its mnt/ root 0700 (no host account traverses into a mounted home), never 0711', () => {
    const text = read('README.md');
    expect(text).toContain('sudo install -d -m 0700 -o root -g root /srv/halugraph /srv/halugraph/mnt');
    expect(text).not.toMatch(/0711/);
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
    expect(n).toBe(3); // github-client-secret, session-key (gateway), github-app-key (wsd)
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

// ---------------------------------------------------------------------------------------------------------------
// release.sh against stubs
// ---------------------------------------------------------------------------------------------------------------

describe('release.sh (static)', () => {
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
  script: string;
  build: string;
  log: string;
  /** Where release.sh asks wsd (its admin socket, moved into the temp folder). */
  wsdSocket: string;
  run(args: string[], env?: Record<string, string>): Promise<{ code: number | null; out: string }>;
  calls(): string[];
}

const tmpDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
});

const STUBS: Record<string, string> = {
  id: 'if [ "$1" = -u ]; then echo "${STUB_UID:-0}"; else exec /usr/bin/id "$@"; fi',
  chown: 'echo "chown $*" >> "$STUB_LOG"',
  // is-active: what release.sh asks when wsd's socket does not answer (stopped, starting, or stopping); "none": no output
  systemctl: 'echo "systemctl $*" >> "$STUB_LOG"; if [ "$1" = is-active ]; then [ "${STUB_WSD_STATE:-inactive}" = none ] || echo "${STUB_WSD_STATE:-inactive}"; [ "${STUB_WSD_STATE:-inactive}" = active ]; fi',
  sleep: 'exit 0',
  // the gateway reports the release it runs from (spec §13.9, D3: config.version is the release name)
  curl: 'echo "curl $*" >> "$STUB_LOG"; printf \'{"ok":true,"version":"%s"}\' "${STUB_HEALTH_VERSION:-$(basename "$(readlink "$STUB_CURRENT")")}"',
  docker: [
    'echo "docker $*" >> "$STUB_LOG"',
    'case "$1" in',
    '  build) exit "${STUB_BUILD_EXIT:-0}" ;;',
    // the smoke's lines in its order; the wrappers' --version lines as Playwright 1.63's x64 browsers print them (Chrome
    // for Testing ends its line with a space; arm64 has Playwright's own Chromium build: "Chromium 153.0.8010.12")
    '  run) printf "halugraph %s\\nv22.20.0\\ngit version 2.43.0\\n2.1.0 (Claude Code)\\ncodex-cli 0.50.0\\n%s\\nVersion 1.63.0\\n%s\\n%s\\n%s\\n" "${STUB_SMOKE_VERSION:-0.1.0}" "${STUB_SMOKE_PROJECT-project: created}" "${STUB_SMOKE_CHROMIUM-Google Chrome for Testing 153.0.8010.12 }" "${STUB_SMOKE_FIREFOX-Mozilla Firefox 155.0}" "${STUB_SMOKE_BROWSERS-playwright chromium: ok\\nplaywright firefox: ok\\nplaywright webkit: ok}"; exit "${STUB_RUN_EXIT:-0}" ;;',
    '  image) exit "${STUB_IMAGE_EXIT:-0}" ;;',
    'esac',
  ].join('\n'),
};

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
  const script = path.join(root, 'release.sh');
  const text = read('release.sh')
    .replace('RELEASES=/opt/halugraph/releases', `RELEASES='${host}/opt/releases'`)
    .replace('CURRENT=/opt/halugraph/current', `CURRENT='${host}/opt/current'`)
    .replace('CONFIG=/etc/halugraph/cloud.yaml', `CONFIG='${host}/etc/cloud.yaml'`)
    .replace('WSD_ADMIN_SOCKET=/run/halugraph-wsd/admin.sock', `WSD_ADMIN_SOCKET='${host}/run/admin.sock'`)
    .replace('NODE=/usr/bin/node', `NODE='${process.execPath}'`);
  expect(text).not.toContain('/opt/halugraph/releases\n');
  expect(text).not.toContain('/run/halugraph-wsd/admin.sock\n');
  expect(text).not.toContain('NODE=/usr/bin/node\n');
  await fsp.mkdir(path.join(host, 'run'));
  await fsp.writeFile(script, text, { mode: 0o755 });
  // a build as `npm run build` + the copy of step 5 leave it
  const build = path.join(root, 'halugraph build ✨');
  const files: Record<string, string> = {
    'bin/halugraph.js': '#!/usr/bin/env node\n',
    'bin/halugraph-cloud.js': '#!/usr/bin/env node\n',
    'dist/server/cli.mjs': '//\n',
    'dist/server/cloud.mjs': '//\n',
    'dist/ui/index.html': '<!doctype html>\n',
    'dist/dashboard/index.html': '<!doctype html>\n',
    'dist/build-info.json': '{\n  "version": "0.1.0",\n  "commit": "abc1234",\n  "dirty": false\n}\n',
    'templates/project/AGENTS.md': '# agents\n',
    'package.json': '{\n  "name": "halugraph",\n  "version": "0.1.0"\n}\n',
    'deploy/workspace/Dockerfile': 'FROM scratch\n',
    'deploy/workspace/versions.env': filledVersions(),
    'deploy/ornio/release.sh': '#!/bin/sh\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    await fsp.mkdir(path.dirname(path.join(build, rel)), { recursive: true });
    await fsp.writeFile(path.join(build, rel), body);
  }
  await fsp.cp(path.join(DEPLOY, 'systemd'), path.join(build, 'deploy', 'ornio', 'systemd'), { recursive: true });
  const log = path.join(root, 'calls.log');
  await fsp.writeFile(log, '');
  return {
    root,
    script,
    build,
    log,
    wsdSocket: path.join(host, 'run', 'admin.sock'),
    run: (args, env = {}) =>
      new Promise((resolve) => {
        const child = spawn('/bin/sh', [script, ...args], {
          cwd: root,
          env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, LANG: 'C.UTF-8', STUB_LOG: log, STUB_CURRENT: path.join(host, 'opt', 'current'), ...env },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
        child.stderr.setEncoding('utf8').on('data', (d: string) => (out += d));
        const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
        child.on('close', (code) => {
          clearTimeout(timer);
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
    expect(fs.readdirSync(dest).sort()).toEqual(['bin', 'deploy', 'dist', 'package.json', 'templates']);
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
    expect(fs.existsSync(path.join(opt, 'current'))).toBe(false);
    expect(fs.existsSync(path.join(opt, 'releases', '0.1.0-abc1234'))).toBe(false);
    expect(s.calls().filter((c) => c.startsWith('docker tag'))).toEqual([]);
    expect(s.calls().filter((c) => /^systemctl (daemon-reload|restart|start|stop)/.test(c))).toEqual([]);
    // arm64 (ornio): Playwright's own Chromium build names itself "Chromium"
    const ok = await s.run([s.build], { STUB_SMOKE_CHROMIUM: 'Chromium 153.0.8010.12' });
    expect(ok.code, ok.out).toBe(0);
    expect(fs.readdirSync(path.join(opt, 'releases'))).toEqual(['0.1.0-abc1234']);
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
    expect(help.out).toMatch(/release\.sh \[--force\] <dir>/);
    expect(help.out).toMatch(/--force/);
    expect((await s.run([])).code).toBe(2);
    expect((await s.run(['--bogus'])).code).toBe(2);
  });
});
