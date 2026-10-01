import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CloudConfig } from './contracts';
import {
  defaultGatewayFromRoute,
  doctor,
  exitCodeOf,
  parseMeminfo,
  parseProbeOutput,
  probeWorkspace,
  runcVersionOk,
  runDoctor,
  uidRangeProblems,
  versionAtLeast,
  type DoctorDeps,
  type FileInfo,
} from './doctor';
import { startFakeDocker, type FakeDocker } from './testing/fakeDocker';
import { createDockerClient } from './wsd/docker';
import { createFirewall } from './wsd/firewall';
import { recordingRunner } from './wsd/runner';
import { fakeNetfilter } from './wsd/testHost';

const LINUX = process.platform === 'linux';
const d = LINUX ? describe : describe.skip;
const GIB = 1024 ** 3;
const NOW = Date.UTC(2026, 9, 1, 12, 0, 0);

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

  function deps(over: Partial<DoctorDeps> & { files?: Record<string, FileInfo | null>; texts?: Record<string, string | null>; responses?: Record<string, () => Response> } = {}): DoctorDeps {
    const nf = fakeNetfilter();
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => ['203.0.113.7'] });
    const okFile: FileInfo = { uid: 0, mode: 0o100400, size: 10, isFile: true };
    const files: Record<string, FileInfo | null> = {
      '/etc/halugraph/cloud.yaml': { uid: 0, mode: 0o100640, size: 100, isFile: true },
      '/etc/halugraph/credentials/github-client-secret': okFile,
      '/etc/halugraph/credentials/session-key': okFile,
      '/etc/halugraph/credentials/github-app-key': okFile,
      ...over.files,
    };
    const texts: Record<string, string | null> = {
      '/etc/halugraph/credentials/github-app-key': 'PEM',
      '/etc/halugraph/credentials/github-client-secret': 'secret\n',
      '/etc/passwd': 'root:x:0:0::/root:/bin/bash\n',
      '/etc/subuid': 'skmp:100000:65536\n',
      '/proc/meminfo': 'MemTotal: 30000000 kB\nMemAvailable: 20000000 kB\n',
      ...certs,
      ...over.texts,
    };
    const responses: Record<string, () => Response> = {
      'https://github.example/login/oauth/access_token': () => Response.json({ error: 'bad_verification_code' }),
      'https://halugraph.example/_/health': () => Response.json({ ok: true, version: '0.7.0' }, { headers: { 'cf-ray': '8abc-AMS', 'cf-cache-status': 'DYNAMIC' } }),
      preview: () => new Response('not found', { status: 404 }),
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
        const r = responses[u] ?? (/^https:\/\/[a-z2-7]{16}\.hlg-preview\.example\/$/.test(u) ? responses.preview : null);
        if (!r) throw new Error(`unexpected fetch ${u}`);
        return r();
      }) as typeof fetch,
      githubApp: () => ({ appInfo: async () => ({ id: 42, slug: 'halugraph' }) }) as never,
      firewall: () => ({ ...fw, check: async () => (await fw.install(), fw.check()) }),
      allocatedBytes: async () => 300 * GIB,
      tlsWithoutClientCert: async () => 'refused',
      lanGateway: async () => '192.168.1.1',
      now: () => NOW,
      ...over,
    };
  }

  it('a healthy deployment passes everything (exit 0), with the facts of spec §13.12', async () => {
    const r = await doctor(deps(), { configPath: '/etc/halugraph/cloud.yaml', probe: true });
    const bad = r.findings.filter((f) => f.status === 'fail' || f.status === 'warn');
    expect(bad, JSON.stringify(bad)).toEqual([]);
    expect(r.exitCode).toBe(0);
    expect(r.findings.map((f) => f.id)).toEqual(
      expect.arrayContaining(['config', 'acl', 'cred:github-app-key', 'secrets', 'github-app', 'github-oauth', 'docker-version', 'runc', 'cgroups', 'apparmor', 'runtime', 'live-restore', 'uids', 'slice', 'firewall', 'store', 'memory', 'tls-public', 'tls-preview', 'aop', 'e2e-health', 'e2e-cache', 'e2e-preview', 'probe:CapEff is 0']),
    );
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
        files: { '/etc/halugraph/credentials/session-key': { uid: 1000, mode: 0o100644, size: 10, isFile: true }, '/etc/halugraph/credentials/github-client-secret': null },
        texts: { '/etc/passwd': 'x:x:2000001:1::/:/bin/sh\n', '/etc/halugraph/tls/origin-hlg-preview.example.pem': certs['/etc/halugraph/tls/origin-halugraph.example.pem'] },
        responses: { 'https://halugraph.example/_/health': () => Response.json({ ok: true, version: '0.6.0' }, { headers: { 'cf-cache-status': 'HIT' } }) },
        checkAcl: async () => ({ error: '/etc/halugraph/acl.yaml: writable by group or others (chmod 0640)' }),
        firewall: () => ({ plan: () => ({ chains: [], jumps: [] }), install: async () => [], check: async () => ['iptables -N HLG-IN'] }),
        tlsWithoutClientCert: async () => 'answered',
        allocatedBytes: async () => 700 * GIB,
      }),
      { configPath: '/etc/halugraph/cloud.yaml', probe: false },
    );
    const by = Object.fromEntries(r.findings.map((f) => [f.id, f]));
    for (const id of ['acl', 'cred:session-key', 'cred:github-client-secret', 'docker-version', 'runc', 'cgroups', 'apparmor', 'uids', 'firewall', 'store', 'tls-preview', 'aop', 'e2e-cache']) {
      expect(by[id]?.status, id).toBe('fail');
      expect(by[id]?.fix, id).toBeTruthy();
    }
    for (const id of ['live-restore', 'default-runtime', 'e2e-health']) expect(by[id]?.status, id).toBe('warn');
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
