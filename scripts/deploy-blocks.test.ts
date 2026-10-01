/**
 * deploy/ornio (spec §13.9): the files the operator installs on the host.
 *
 * - The blocks quoted in the spec (cloud.yaml and the Apache vhost of §13.9, the ACL example of §13.3) equal the
 *   files byte for byte; the preview vhost is the main one with only its names and certificate changed.
 * - The shipped cloud.yaml is accepted by the gateway's own parser once the operator filled in the App's client id.
 * - The systemd units carry the values of §13.4 / §13.9 (and wsd none of the mount-namespace options).
 * - The runbook marks every root block "Needs the host owner's approval." and keeps the preflight read-only.
 * - release.sh runs against stubs of docker / systemctl / curl in a temp folder (Linux only).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCloudConfig } from '../src/cloud/config';
import { removeTree } from '../src/server/testSpawn';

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

  it('acl.yaml is the §13.3 example', () => {
    const blocks = codeBlocks(specSection('13.3'), 'yaml');
    expect(blocks).toHaveLength(1);
    expect(read('acl.yaml')).toBe(blocks[0]);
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

describe('the shipped cloud.yaml against the gateway parser (src/cloud/config.ts)', () => {
  it('is refused as shipped (the App placeholders must be filled in) and accepted once they are', () => {
    const text = read('cloud.yaml');
    expect(() => parseCloudConfig(text, { version: '0.1.0' })).toThrow(/client_id/);
    const filled = text.replace('Iv23…', 'Iv23liAbCdEf0123456789');
    const cfg = parseCloudConfig(filled, { version: '0.1.0' });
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
    expect(u.Service.Environment).toBeUndefined(); // secrets never in the environment
    expect(u.Service.SupplementaryGroups ?? []).not.toContain('docker');
    expect(one(u, 'Unit', 'Requires')).toBe('halugraph-gateway.socket');
    expect(one(u, 'Service', 'ExecStart')).toBe('/usr/bin/node /opt/halugraph/current/bin/halugraph-cloud.js gateway --config /etc/halugraph/cloud.yaml');
    expect(Number(one(u, 'Service', 'TimeoutStopSec'))).toBeLessThanOrEqual(10);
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

const APPROVAL = /Needs the host owner's approval\./;
const READ_ONLY_ROOT = /^sudo (docker (version|info|ps|network ls)|cat |runc --version|aa-status --enabled|iptables -S|ip6tables -S|apache2ctl -S|losetup -l)/;

describe('the operator runbook (deploy/ornio/README.md)', () => {
  it('names every file of deploy/ornio', () => {
    const text = read('README.md');
    const files = (fs.readdirSync(DEPLOY, { recursive: true }) as string[]).map((f) => f.split(path.sep).join('/')).filter((f) => fs.statSync(path.join(DEPLOY, f)).isFile() && f !== 'README.md');
    for (const f of files) expect(text, f).toContain(`\`${f}\``);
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
  systemctl: 'echo "systemctl $*" >> "$STUB_LOG"',
  sleep: 'exit 0',
  curl: 'echo "curl $*" >> "$STUB_LOG"; printf \'{"ok":true,"version":"%s"}\' "${STUB_HEALTH_VERSION:-0.1.0}"',
  docker: [
    'echo "docker $*" >> "$STUB_LOG"',
    'case "$1" in',
    '  build) exit "${STUB_BUILD_EXIT:-0}" ;;',
    '  run) printf "halugraph %s\\nv22.20.0\\ngit version 2.43.0\\n2.1.0 (Claude Code)\\ncodex-cli 0.50.0\\n" "${STUB_SMOKE_VERSION:-0.1.0}"; exit "${STUB_RUN_EXIT:-0}" ;;',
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
    .replace('CONFIG=/etc/halugraph/cloud.yaml', `CONFIG='${host}/etc/cloud.yaml'`);
  expect(text).not.toContain('/opt/halugraph/releases\n');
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
    run: (args, env = {}) =>
      new Promise((resolve) => {
        const child = spawn('/bin/sh', [script, ...args], {
          cwd: root,
          env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, LANG: 'C.UTF-8', STUB_LOG: log, ...env },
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
    expect(calls[at(/^docker build/)]).toContain('-t halugraph-workspace:0.1.0-abc1234');
    expect(calls[at(/^docker build/)]).not.toContain('-t halugraph-workspace:0.1.0 ');
    expect(calls[at(/^docker run/)]).toMatch(/--network none --read-only .*--cap-drop ALL --security-opt no-new-privileges=true/);
    expect(at(/^docker run/)).toBeGreaterThan(at(/^docker build/));
    expect(at(/^docker tag halugraph-workspace:0.1.0-abc1234 halugraph-workspace:0\.1\.0$/)).toBeGreaterThan(at(/^docker run/)); // tagged only after the smoke
    expect(calls.filter((c) => c.startsWith('systemctl'))).toEqual(['systemctl daemon-reload', 'systemctl restart halugraph-wsd.service', 'systemctl restart halugraph-gateway.service']);
    expect(calls[at(/^curl/)]).toContain('Host: halugraph.example');
    expect(r.out).toContain('0.1.0-abc1234 is live');
  });

  it('a second release keeps the first, and --rollback switches back (retagging the image)', async () => {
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
    expect(s.calls()).toContain('docker tag halugraph-workspace:0.1.0-abc1234 halugraph-workspace:0.1.0');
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
    const smoke = await s.run([s.build], { STUB_SMOKE_VERSION: '0.0.9' });
    expect(smoke.code).toBe(1);
    expect(smoke.out).toMatch(/another halugraph version/);
    expect(fs.existsSync(path.join(opt, 'current'))).toBe(false);
    expect(fs.existsSync(path.join(opt, 'releases', '0.1.0-abc1234'))).toBe(false);
    expect(s.calls().filter((c) => c.startsWith('docker tag'))).toEqual([]);
    expect(s.calls().filter((c) => c.startsWith('systemctl'))).toEqual([]);
    const ok = await s.run([s.build]);
    expect(ok.code, ok.out).toBe(0);
    expect(fs.readdirSync(path.join(opt, 'releases'))).toEqual(['0.1.0-abc1234']);
  });

  it('a gateway that answers another version fails the release and names the rollback', async () => {
    const s = await stubbed();
    expect((await s.run([s.build])).code).toBe(0);
    await fsp.writeFile(path.join(s.build, 'dist', 'build-info.json'), '{"version": "0.1.0", "commit": "def5678", "dirty": false}\n');
    const r = await s.run([s.build], { STUB_HEALTH_VERSION: '0.0.1' });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/expected version 0\.1\.0/);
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

  it('usage', async () => {
    const s = await stubbed();
    const help = await s.run(['--help']);
    expect(help.code).toBe(0);
    expect(help.out).toMatch(/release\.sh <dir>/);
    expect((await s.run([])).code).toBe(2);
    expect((await s.run(['--bogus'])).code).toBe(2);
  });
});
