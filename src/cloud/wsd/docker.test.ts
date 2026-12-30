import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { makeRng } from '../../shared/testHelpers';
import { MAX_BUNDLE_BYTES } from '../job/protocol';
import { resolveShell } from '../../server/terminal/shells';
import { startFakeDocker, type FakeDocker } from '../testing/fakeDocker';
import {
  allocateSubnet,
  createDockerClient,
  demuxDockerStream,
  DockerError,
  isHostInSubnet,
  JOB_MEMORY_BYTES,
  JOB_TMPFS_BYTES,
  jobContainerSpec,
  jobsNetworkSpec,
  muxFrame,
  neverUsedProblems,
  statsFromEngine,
  WORKSPACE_ENTRY,
  workspaceContainerSpec,
  workspaceNetworkSpec,
  type WorkspaceContainerInput,
} from './docker';
import { passwdFile } from './passwd';
import { AI_SOCKET_IN_CONTAINER } from '../../shared/halugraphAi';
import { aiSocketPath } from '../ai/protocol';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** The text between `start` (included) and the next `end` after it. */
function between(text: string, start: string, end: string): string {
  const i = text.indexOf(start);
  if (i < 0) throw new Error(`not found: ${start}`);
  const j = text.indexOf(end, i + start.length);
  return text.slice(i, j < 0 ? undefined : j);
}

const LINUX_ONLY = process.platform === 'win32' ? describe.skip : describe;

const WS: WorkspaceContainerInput = {
  seq: 7,
  user: 1234567,
  login: 'skmp',
  name: 'Stefanos K',
  uid: 2000007,
  maxRunningProjects: 4,
  version: '0.7.0',
  runtime: 'runc',
  slice: 'halugraph-ws.slice',
  dns: ['1.1.1.1', '9.9.9.9'],
  cpus: 4,
  memoryBytes: 6 * 1024 ** 3,
  pids: 2048,
  tmpBytes: 2 * 1024 ** 3,
  homeSource: '/srv/halugraph/mnt/7',
  runSource: '/run/halugraph-wsd/ws/7',
};

describe('workspace container (spec §13.4)', () => {
  it('is exactly the docker run of the spec', () => {
    expect(workspaceContainerSpec(WS)).toEqual({
      Image: 'halugraph-workspace:0.7.0',
      Cmd: [
        '/usr/local/bin/node',
        '/opt/halugraph/bin/halugraph-cloud.js',
        'workspace',
        '--listen',
        '0.0.0.0:7070',
        '--key-file',
        '/run/halugraph/workspace.key',
        '--max-running-projects',
        '4',
        '--user-id',
        '1234567',
        '--login',
        'skmp',
        '--name',
        'Stefanos K',
      ],
      User: '2000007:2000007',
      Hostname: 'workspace',
      Env: ['HOME=/home/artist', 'SHELL=/bin/bash', 'NVIDIA_VISIBLE_DEVICES=void'],
      Labels: { 'org.halugraph.workspace': '1234567', 'org.halugraph.version': '0.7.0', 'org.halugraph.seq': '7' },
      StopTimeout: 10,
      AttachStdin: false,
      AttachStdout: false,
      AttachStderr: false,
      OpenStdin: false,
      StdinOnce: false,
      Tty: false,
      HostConfig: {
        Runtime: 'runc',
        CgroupParent: 'halugraph-ws.slice',
        NetworkMode: 'hlg-net-7',
        Dns: ['1.1.1.1', '9.9.9.9'],
        ReadonlyRootfs: true,
        Tmpfs: { '/tmp': 'rw,nosuid,nodev,exec,size=2147483648,mode=1777', '/run': 'rw,nosuid,nodev,noexec,size=16m,mode=0755' },
        Mounts: [
          { Type: 'bind', Source: '/srv/halugraph/mnt/7', Target: '/home/artist', ReadOnly: false, BindOptions: { Propagation: 'rprivate' } },
          { Type: 'bind', Source: '/run/halugraph-wsd/ws/7', Target: '/run/halugraph', ReadOnly: true, BindOptions: { Propagation: 'rprivate' } },
        ],
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges=true', 'apparmor=docker-default'],
        PidsLimit: 2048,
        Memory: 6442450944,
        MemorySwap: 6442450944,
        NanoCpus: 4e9,
        ShmSize: 268435456,
        Ulimits: [
          { Name: 'nofile', Soft: 65536, Hard: 65536 },
          { Name: 'core', Soft: 0, Hard: 0 },
        ],
        OomScoreAdj: 500,
        Init: true,
        RestartPolicy: { Name: 'no' },
        LogConfig: { Type: 'local', Config: { 'max-size': '5m', 'max-file': '2' } },
        Privileged: false,
        PublishAllPorts: false,
      },
      NetworkingConfig: { EndpointsConfig: { 'hlg-net-7': {} } },
    });
  });

  it('the command is absolute (G1): the image\'s node runs the launcher, never a halugraph-cloud or node found on the PATH', () => {
    expect(WORKSPACE_ENTRY).toEqual(['/usr/local/bin/node', '/opt/halugraph/bin/halugraph-cloud.js']);
    expect(workspaceContainerSpec(WS).Cmd.slice(0, 4)).toEqual([...WORKSPACE_ENTRY, 'workspace', '--listen']);
    expect(workspaceContainerSpec({ ...WS, publicHost: 'halugraph.com', name: undefined }).Cmd.slice(0, 3)).toEqual([...WORKSPACE_ENTRY, 'workspace']);
    for (const p of WORKSPACE_ENTRY) expect(path.posix.isAbsolute(p), p).toBe(true);
    // the job container has no user volume (nothing of a user's is on its PATH): it stays as it is
    expect(jobContainerSpec({ seq: 7, user: 1, version: '0.7.0', runtime: 'runc', slice: 's', dns: [] }).Cmd).toEqual(['halugraph-cloud', 'job']);
  });

  it('the image backs the absolute command: node unpacked to /usr/local, the launcher copied to /opt/halugraph/bin, no ENTRYPOINT (deploy/workspace/Dockerfile)', () => {
    const dockerfile = fs.readFileSync(path.join(ROOT, 'deploy', 'workspace', 'Dockerfile'), 'utf8');
    // one instruction per entry, its continuation lines joined
    const instructions = dockerfile.replace(/\\\n/g, ' ').split('\n').filter((l) => /^[A-Z]+\s/.test(l));
    // Node's tarball holds node-v<version>-linux-<arch>/bin/node: stripped of its first component under /usr/local
    const nodeRun = instructions.filter((l) => l.startsWith('RUN ') && l.includes('node-v${NODE_VERSION}-linux-'));
    expect(nodeRun).toHaveLength(1);
    expect(nodeRun[0]).toMatch(/\btar -xJf "\/tmp\/\$file" -C \/usr\/local --strip-components=1\b/);
    expect(WORKSPACE_ENTRY[0]).toBe('/usr/local/bin/node');
    // COPY bin/ puts the repository's bin/halugraph-cloud.js at /opt/halugraph/bin/halugraph-cloud.js
    expect(instructions).toContain('COPY bin/ /opt/halugraph/bin/');
    expect(WORKSPACE_ENTRY[1]).toBe(`/opt/halugraph/bin/${path.basename(WORKSPACE_ENTRY[1])}`);
    const launcher = fs.readFileSync(path.join(ROOT, 'bin', path.basename(WORKSPACE_ENTRY[1])), 'utf8');
    // its shebang would look node up on the PATH: the entry names node itself
    expect(launcher.split('\n')[0]).toBe('#!/usr/bin/env node');
    // the reason the command must be absolute: the PATH starts with the user's ~/.local/bin (their `npm i -g`), on
    // their volume, so a relative `halugraph-cloud` — or `node` for the shebang — would find a file of theirs first, and
    // it would run before the uplink cap is in place (spec §13.4 Network speed)
    const pathEnv = [...instructions.filter((l) => l.startsWith('ENV ')).join('\n').matchAll(/\bPATH=(\S+)/g)].map((m) => m[1]);
    expect(pathEnv).toHaveLength(1);
    expect(pathEnv[0].split(':')[0]).toBe('/home/artist/.local/bin');
    // docker-init (tini) runs Cmd[0] itself: no ENTRYPOINT (nor CMD) of the image comes before it
    expect(instructions.filter((l) => /^(ENTRYPOINT|CMD)\s/.test(l))).toEqual([]);
  });

  it('the spec\'s docker run names the same absolute command (spec §13.4)', () => {
    const run = between(fs.readFileSync(path.join(ROOT, 'docs', 'spec.md'), 'utf8'), '  docker run --name hlg-ws-<n>', '\n  ```');
    expect(run).toContain('halugraph-workspace:<version> /usr/local/bin/node /opt/halugraph/bin/halugraph-cloud.js workspace --listen 0.0.0.0:7070');
    expect(run).toContain(`halugraph-workspace:<version> ${WORKSPACE_ENTRY.join(' ')} workspace`);
  });

  it('sets HOME and SHELL as the artist\'s passwd entry has them, so a terminal tab starts bash -l (spec §11.2, §13.4); the spec\'s docker run lists the same --env', () => {
    const spec = workspaceContainerSpec(WS);
    const env = Object.fromEntries(spec.Env.map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]));
    const artist = passwdFile(WS.uid, WS.login).split('\n').find((l) => l.startsWith('artist:'))!.split(':');
    expect([env.HOME, env.SHELL]).toEqual([artist[5], artist[6]]);
    expect(env.SHELL).toBe('/bin/bash');
    // without SHELL, spec §11.2 falls back to /bin/sh -l (dash on Ubuntu) although the account's shell is bash
    const image = new Set(['/bin/bash', '/bin/sh']);
    expect(resolveShell(undefined, { platform: 'linux', env, exists: (f) => image.has(f) })).toEqual({ kind: 'bash', file: '/bin/bash', args: ['-l'], title: 'bash' });
    const run = between(fs.readFileSync(path.join(ROOT, 'docs', 'spec.md'), 'utf8'), '  docker run --name hlg-ws-<n>', '\n  ```');
    expect([...run.matchAll(/--env (\S+)/g)].map((m) => m[1])).toEqual(spec.Env);
  });

  it('(halugraph AI, spec §13.17) no mount and no flag of its own: the broker\'s socket comes through the read-only run folder mount (ws/<n>/ai/gemini.sock → /run/halugraph/ai/gemini.sock); the never-used list still passes', () => {
    const spec = workspaceContainerSpec(WS);
    expect(spec.HostConfig.Mounts).toEqual([
      { Type: 'bind', Source: '/srv/halugraph/mnt/7', Target: '/home/artist', ReadOnly: false, BindOptions: { Propagation: 'rprivate' } },
      { Type: 'bind', Source: '/run/halugraph-wsd/ws/7', Target: '/run/halugraph', ReadOnly: true, BindOptions: { Propagation: 'rprivate' } },
    ]);
    // the supervisor's defaults are the container's paths: wsd's command line names nothing of halugraph AI
    const run = spec.HostConfig.Mounts.find((m) => m.Target === '/run/halugraph')!;
    expect(AI_SOCKET_IN_CONTAINER).toBe(path.posix.join(run.Target, 'ai', 'gemini.sock'));
    expect(aiSocketPath({ backend: 'docker', dataDir: '/var/lib/halugraph', docker: { wsdSocket: '/run/halugraph-wsd/wsd.sock' } }, { userId: 1234567, seq: 7 })).toBe(path.posix.join(run.Source, 'ai', 'gemini.sock'));
    expect(spec.Cmd.filter((a) => a.startsWith('--ai-'))).toEqual([]);
    expect(neverUsedProblems(spec)).toEqual([]);
  });

  it('names the runtime (gVisor too) and never uses anything of the never-used list', () => {
    expect(workspaceContainerSpec({ ...WS, runtime: 'runsc' }).HostConfig.Runtime).toBe('runsc');
    expect(neverUsedProblems(workspaceContainerSpec(WS))).toEqual([]);
    expect(neverUsedProblems(jobContainerSpec({ seq: 7, user: 1, version: '0.7.0', runtime: 'runc', slice: 'halugraph-ws.slice', dns: ['1.1.1.1'] }))).toEqual([]);
  });

  it('the never-used check catches each forbidden option', () => {
    const base = workspaceContainerSpec(WS);
    const variants: [string, (s: ReturnType<typeof workspaceContainerSpec>) => void, RegExp][] = [
      ['privileged', (s) => ((s.HostConfig as Record<string, unknown>).Privileged = true), /Privileged/],
      ['devices', (s) => ((s.HostConfig as Record<string, unknown>).Devices = [{ PathOnHost: '/dev/nvhost-ctrl' }]), /Devices/],
      ['cap-add', (s) => ((s.HostConfig as Record<string, unknown>).CapAdd = ['SYS_ADMIN']), /CapAdd/],
      ['network host', (s) => (s.HostConfig.NetworkMode = 'host'), /NetworkMode/],
      ['pid host', (s) => ((s.HostConfig as Record<string, unknown>).PidMode = 'host'), /PidMode/],
      ['ipc host', (s) => ((s.HostConfig as Record<string, unknown>).IpcMode = 'host'), /IpcMode/],
      ['seccomp unconfined', (s) => s.HostConfig.SecurityOpt.push('seccomp=unconfined'), /unconfined/],
      ['systempaths unconfined', (s) => s.HostConfig.SecurityOpt.push('systempaths=unconfined'), /unconfined/],
      ['apparmor unconfined', (s) => (s.HostConfig.SecurityOpt = ['no-new-privileges=true', 'apparmor=unconfined']), /unconfined/],
      ['no no-new-privileges', (s) => (s.HostConfig.SecurityOpt = ['apparmor=docker-default']), /no-new-privileges/],
      ['docker socket', (s) => s.HostConfig.Mounts.push({ Type: 'bind', Source: '/var/run/docker.sock', Target: '/var/run/docker.sock', ReadOnly: true }), /socket/],
      ['mount in home', (s) => s.HostConfig.Mounts.push({ Type: 'bind', Source: '/srv/x', Target: '/home/artist/.ssh', ReadOnly: true }), /inside \/home\/artist/],
      ['tmpfs in home', (s) => (s.HostConfig.Tmpfs['/home/artist/cache'] = 'rw'), /inside \/home\/artist/],
      ['binds', (s) => ((s.HostConfig as Record<string, unknown>).Binds = ['/:/host']), /Binds/],
      ['unnamed runtime', (s) => (s.HostConfig.Runtime = ''), /runtime/],
      ['nvidia runtime', (s) => (s.HostConfig.Runtime = 'nvidia'), /nvidia/],
      ['cap-drop missing', (s) => ((s.HostConfig as Record<string, unknown>).CapDrop = []), /CapDrop/],
      ['writable root', (s) => ((s.HostConfig as Record<string, unknown>).ReadonlyRootfs = false), /writable/],
      ['userns host', (s) => ((s.HostConfig as Record<string, unknown>).UsernsMode = 'host'), /UsernsMode/],
    ];
    for (const [name, mutate, re] of variants) {
      const s = structuredClone(base);
      mutate(s);
      expect(neverUsedProblems(s).join('; '), name).toMatch(re);
    }
  });

  it('the never-used check flags a restart policy other than "no" (G5: a container Docker restarted gets a new network namespace without the uplink cap)', () => {
    const job = jobContainerSpec({ seq: 7, user: 1, version: '0.7.0', runtime: 'runc', slice: 'halugraph-ws.slice', dns: ['1.1.1.1'] });
    for (const base of [workspaceContainerSpec(WS), job]) {
      expect(base.HostConfig.RestartPolicy).toEqual({ Name: 'no' });
      expect(neverUsedProblems(base)).toEqual([]);
      const policies: [string, unknown][] = [
        ['always', { Name: 'always' }],
        ['on-failure', { Name: 'on-failure', MaximumRetryCount: 3 }],
        ['unless-stopped', { Name: 'unless-stopped' }],
        ['empty name (the daemon default)', { Name: '' }],
        ['no name', {}],
        ['null', null],
      ];
      for (const [name, policy] of policies) {
        const s = structuredClone(base) as unknown as { HostConfig: Record<string, unknown> };
        s.HostConfig.RestartPolicy = policy;
        expect(neverUsedProblems(s), name).toEqual(['RestartPolicy is not "no"']);
      }
      const absent = structuredClone(base) as unknown as { HostConfig: Record<string, unknown> };
      delete absent.HostConfig.RestartPolicy;
      expect(neverUsedProblems(absent), 'absent').toEqual(['RestartPolicy is not "no"']);
    }
  });

  it('passes the identity as flags (name cleaned, omitted when empty) and refuses a bad login', () => {
    expect(workspaceContainerSpec({ ...WS, name: undefined }).Cmd.slice(-2)).toEqual(['--login', 'skmp']);
    expect(workspaceContainerSpec({ ...WS, name: ' \n ' }).Cmd).not.toContain('--name');
    expect(workspaceContainerSpec({ ...WS, name: '-x\n--evil' }).Cmd.slice(-2)).toEqual(['--name', '-x --evil']);
    for (const login of ['SKMP', '', '--evil', 'a b']) expect(() => workspaceContainerSpec({ ...WS, login })).toThrow(/login/);
  });

  it('auth: password: --public-host <host> (a password user\'s user.email host, spec §13.4) after the identity; none without one; a bad host is refused', () => {
    const pw = { ...WS, user: 2 ** 50 + 7, publicHost: 'halugraph.com' };
    expect(workspaceContainerSpec(pw).Cmd.slice(-4)).toEqual(['--name', 'Stefanos K', '--public-host', 'halugraph.com']);
    expect(workspaceContainerSpec({ ...pw, name: undefined }).Cmd.slice(-4)).toEqual(['--login', 'skmp', '--public-host', 'halugraph.com']);
    expect(workspaceContainerSpec({ ...pw, publicHost: null }).Cmd).not.toContain('--public-host');
    expect(workspaceContainerSpec(WS).Cmd).not.toContain('--public-host');
    // the supervisor would refuse it (parseHostName) and never start: refused here, before docker is asked
    for (const publicHost of ['my_host.example', '--evil', 'a b', 'halugraph.com:443', 'https://halugraph.com', '']) {
      expect(() => workspaceContainerSpec({ ...pw, publicHost }), publicHost).toThrow(/public host/);
    }
  });

  it('refuses a version that is not a plain tag', () => {
    for (const v of ['', 'latest@sha256:x', '0.7.0 --privileged', '../x', 'a/b', ':x']) expect(() => workspaceContainerSpec({ ...WS, version: v })).toThrow(/version/);
  });

  it('the network: own bridge hlg<n>, a /28, no ICC, IPv4 only', () => {
    expect(workspaceNetworkSpec({ seq: 7, user: 1234567, subnet: '10.213.0.112/28' })).toEqual({
      Name: 'hlg-net-7',
      Driver: 'bridge',
      Internal: false,
      Attachable: false,
      EnableIPv6: false,
      IPAM: { Driver: 'default', Config: [{ Subnet: '10.213.0.112/28', Gateway: '10.213.0.113' }] },
      Options: {
        'com.docker.network.bridge.name': 'hlg7',
        'com.docker.network.bridge.enable_icc': 'false',
        'com.docker.network.bridge.enable_ip_masquerade': 'true',
        'com.docker.network.enable_ipv6': 'false',
      },
      Labels: { 'org.halugraph.network': '1', 'org.halugraph.workspace': '1234567' },
    });
    expect(jobsNetworkSpec('10.213.0.0/28').Options['com.docker.network.bridge.name']).toBe('hlgjobs');
    expect(() => workspaceNetworkSpec({ seq: 7, user: 1, subnet: '10.213.0.0/24' })).toThrow(/28/);
    expect(() => workspaceNetworkSpec({ seq: 1234567890123, user: 1, subnet: '10.213.0.0/28' })).toThrow(/bridge name/);
  });
});

describe('job container (spec §13.8 step 5)', () => {
  it('is exactly the docker run of the spec, with stdin open and nothing secret in it', () => {
    const s = jobContainerSpec({ seq: 7, user: 1234567, version: '0.7.0', runtime: 'runc', slice: 'halugraph-ws.slice', dns: ['1.1.1.1', '9.9.9.9'] });
    expect(s).toEqual({
      Image: 'halugraph-workspace:0.7.0',
      Cmd: ['halugraph-cloud', 'job'],
      User: '65534:65534',
      Env: [],
      Labels: { 'org.halugraph.job': '1234567', 'org.halugraph.seq': '7', 'org.halugraph.version': '0.7.0' },
      StopTimeout: 5,
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      OpenStdin: true,
      StdinOnce: true,
      Tty: false,
      HostConfig: {
        Runtime: 'runc',
        CgroupParent: 'halugraph-ws.slice',
        NetworkMode: 'hlg-jobs',
        Dns: ['1.1.1.1', '9.9.9.9'],
        ReadonlyRootfs: true,
        Tmpfs: { '/work': 'rw,nosuid,nodev,size=4g' },
        Mounts: [],
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges=true', 'apparmor=docker-default'],
        PidsLimit: 128,
        // the /work tmpfs is charged to the job's memory: 4 GiB of it + 2 GiB for git (spec §13.8 step 5)
        Memory: 6 * 1024 ** 3,
        MemorySwap: 6 * 1024 ** 3,
        NanoCpus: 1e9,
        RestartPolicy: { Name: 'no' },
        AutoRemove: true,
        LogConfig: { Type: 'none', Config: {} },
        Privileged: false,
        PublishAllPorts: false,
      },
      NetworkingConfig: { EndpointsConfig: { 'hlg-jobs': {} } },
    });
    // a push of a 2 GiB bundle keeps the bundle and the fetched pack (≤ 4 GiB) on the tmpfs and still has 2 GiB for git
    expect(JOB_MEMORY_BYTES - JOB_TMPFS_BYTES).toBe(2 * 1024 ** 3);
    expect(JOB_TMPFS_BYTES).toBeGreaterThanOrEqual(2 * MAX_BUNDLE_BYTES);
  });
});

describe('subnets', () => {
  it('prefers the block of the sequence number and avoids every used range', () => {
    expect(allocateSubnet('10.213.0.0/16', [], 7)).toBe('10.213.0.112/28');
    expect(allocateSubnet('10.213.0.0/16', ['10.213.0.112/28'], 7)).toBe('10.213.0.0/28');
    expect(allocateSubnet('10.213.0.0/16', ['10.213.0.0/24'], 7)).toBe('10.213.1.0/28');
    expect(allocateSubnet('10.213.0.0/16', ['10.0.0.0/8'], 7)).toBeNull();
    expect(allocateSubnet('10.213.0.0/16', [], 4096 + 7)).toBe('10.213.0.112/28');
    expect(allocateSubnet('10.213.0.0/28', [], 99)).toBe('10.213.0.0/28');
    expect(allocateSubnet('10.213.0.0/28', ['10.213.0.0/28'], 0)).toBeNull();
    expect(() => allocateSubnet('10.213.0.0/29', [], 0)).toThrow();
    expect(() => allocateSubnet('10.213.0.1/16', [], 0)).toThrow();
  });

  it('never hands out a block that overlaps a used range or leaves the pool (seeded)', () => {
    const seed = 0x5ab7;
    const rng = makeRng(seed);
    for (let i = 0; i < 300; i++) {
      const used: string[] = [];
      for (let k = rng.int(40); k > 0; k--) {
        const bits = 20 + rng.int(9);
        const size = 2 ** (32 - bits);
        const base = 10 * 2 ** 24 + 213 * 2 ** 16 + Math.floor(rng.int(2 ** 16) / size) * size;
        used.push(`${[24, 16, 8, 0].map((s) => Math.floor(base / 2 ** s) % 256).join('.')}/${bits}`);
      }
      const got = allocateSubnet('10.213.0.0/16', used, rng.int(10000));
      if (got === null) continue;
      const g = got.split('/')[0].split('.').map(Number);
      expect(g[0] === 10 && g[1] === 213, `seed ${seed} iteration ${i}`).toBe(true);
      for (const u of used) {
        const [ub, ubits] = u.split('/');
        const un = ub.split('.').map(Number).reduce((n, o) => n * 256 + o, 0);
        const gn = g.reduce((n, o) => n * 256 + o, 0);
        const overlap = gn < un + 2 ** (32 - Number(ubits)) && un < gn + 16;
        expect(overlap, `seed ${seed} iteration ${i}: ${got} overlaps ${u}`).toBe(false);
      }
    }
  });

  it('knows the host addresses of a /28', () => {
    expect(isHostInSubnet('10.213.0.114', '10.213.0.112/28')).toBe(true);
    for (const ip of ['10.213.0.112', '10.213.0.113', '10.213.0.127', '10.213.0.128', '10.213.0.111', 'x', '10.213.0.300', '']) expect(isHostInSubnet(ip, '10.213.0.112/28')).toBe(false);
  });
});

describe('docker stream demultiplexing', () => {
  it('splits stdout and stderr frames, also across chunk boundaries', async () => {
    const src = new PassThrough();
    const { stdout, stderr } = demuxDockerStream(src);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    stdout.on('data', (d) => out.push(d));
    stderr.on('data', (d) => err.push(d));
    const all = Buffer.concat([muxFrame(1, Buffer.from('hello ')), muxFrame(2, Buffer.from('warn')), muxFrame(1, Buffer.alloc(0)), muxFrame(1, Buffer.from('wörld'))]);
    for (let i = 0; i < all.length; i += 3) src.write(all.subarray(i, i + 3));
    src.end();
    await once(stdout, 'end');
    expect(Buffer.concat(out).toString()).toBe('hello wörld');
    expect(Buffer.concat(err).toString()).toBe('warn');
  });

  it('a malformed header or a truncated frame is an error', async () => {
    const a = new PassThrough();
    const da = demuxDockerStream(a);
    const ea = once(da.stdout, 'error');
    a.write(Buffer.from('not a frame'));
    expect(String((await ea)[0])).toMatch(/multiplexed/);
    const b = new PassThrough();
    const db = demuxDockerStream(b);
    db.stdout.resume();
    const eb = once(db.stdout, 'error');
    b.write(muxFrame(1, Buffer.from('abcdef')).subarray(0, 10));
    b.end();
    expect(String((await eb)[0])).toMatch(/inside a frame/);
  });

  it('turns engine stats into memory without cache and CPU %', () => {
    expect(
      statsFromEngine({
        memory_stats: { usage: 300, stats: { inactive_file: 100 } },
        cpu_stats: { cpu_usage: { total_usage: 200 }, system_cpu_usage: 2000, online_cpus: 4 },
        precpu_stats: { cpu_usage: { total_usage: 100 }, system_cpu_usage: 1000 },
      }),
    ).toEqual({ memoryBytes: 200, cpuPercent: 40 });
    expect(statsFromEngine({})).toEqual({ memoryBytes: 0, cpuPercent: 0 });
    expect(statsFromEngine(null)).toBeNull();
  });
});

LINUX_ONLY('docker engine client against the fake engine (cloud mode is Linux-only (spec §13))', () => {
  let fake: FakeDocker;
  beforeEach(async () => {
    fake = await startFakeDocker();
  });
  afterEach(async () => {
    await fake.close();
  });

  it('creates the network and the container, starts it and finds its address and labels', async () => {
    const d = createDockerClient(fake.socketPath);
    expect(await d.ping()).toBe(true);
    expect((await d.version()).ApiVersion).toBe('1.47');
    await d.createNetwork(workspaceNetworkSpec({ seq: 7, user: 1234567, subnet: '10.213.0.112/28' }));
    const id = await d.createContainer('hlg-ws-7', workspaceContainerSpec(WS));
    await d.startContainer(id);
    const info = await d.inspectContainer('hlg-ws-7');
    expect(info?.State.Running).toBe(true);
    expect(info?.NetworkSettings?.Networks?.['hlg-net-7']?.IPAddress).toBe('10.213.0.114');
    expect(info?.Config.Labels?.['org.halugraph.version']).toBe('0.7.0');
    expect((await d.listContainers('org.halugraph.workspace=1234567')).map((c) => c.Names[0])).toEqual(['/hlg-ws-7']);
    expect(await d.listContainers('org.halugraph.workspace=999')).toEqual([]);
    expect(await d.stats(id)).toEqual({ memoryBytes: 200 * 1024 * 1024, cpuPercent: 40 });
    // every request used API 1.44, and the create body is the spec, byte for byte
    expect(fake.requests.every((r) => r.version === 'v1.44')).toBe(true);
    const create = fake.find('POST', /^\/containers\/create$/)[0];
    expect(create.query).toEqual({ name: 'hlg-ws-7' });
    expect(create.body).toEqual(workspaceContainerSpec(WS));
    expect(fake.find('POST', /^\/networks\/create$/)[0].body).toEqual(workspaceNetworkSpec({ seq: 7, user: 1234567, subnet: '10.213.0.112/28' }));
    // removing the network of a running container is refused; stop + remove, then it goes
    await expect(d.removeNetwork('hlg-net-7')).rejects.toBeInstanceOf(DockerError);
    await d.stopContainer(id, 10);
    expect(fake.find('POST', /\/stop$/)[0].query).toEqual({ t: '10' });
    expect(await d.removeContainer(id)).toBe(true);
    expect(fake.find('DELETE', /^\/containers\//)[0].query).toEqual({ force: 'true', v: 'false' });
    expect(await d.removeNetwork('hlg-net-7')).toBe(true);
    expect(await d.removeNetwork('hlg-net-7')).toBe(false);
    expect(await d.removeContainer(id)).toBe(false);
    expect(await d.inspectContainer(id)).toBeNull();
  });

  it('stop of a stopped or missing container is fine; errors carry Docker status and message', async () => {
    const d = createDockerClient(fake.socketPath);
    await d.stopContainer('nothing-here', 10);
    fake.failNext('POST', /^\/containers\/create$/, 500, { message: 'disk full' });
    await expect(d.createContainer('hlg-ws-1', workspaceContainerSpec({ ...WS, seq: 1 }))).rejects.toMatchObject({ status: 500, message: expect.stringMatching(/disk full/) });
    await expect(d.createContainer('hlg-ws-1', workspaceContainerSpec({ ...WS, seq: 1 }))).rejects.toMatchObject({ status: 404 }); // its network is missing
  });

  it('refuses ids that could change the request path before sending anything', async () => {
    const d = createDockerClient(fake.socketPath);
    const before = fake.requests.length;
    for (const bad of ['../../networks/x', 'a/b', '', 'x?force=1', 'a b', '%2e%2e']) {
      await expect(d.inspectContainer(bad)).rejects.toMatchObject({ status: 400 });
      await expect(d.removeNetwork(bad)).rejects.toMatchObject({ status: 400 });
    }
    expect(fake.requests.length).toBe(before);
  });

  it('attaches before start, streams stdin and demultiplexed stdout, and waits for the exit code', async () => {
    fake.options.onAttach = (ctx) => {
      const chunks: Buffer[] = [];
      ctx.stdin.on('data', (c: Buffer) => chunks.push(c));
      ctx.stdin.on('end', () => {
        ctx.stderr('progress\n');
        ctx.stdout(Buffer.concat(chunks).toString().toUpperCase());
        ctx.exit(0);
      });
    };
    const d = createDockerClient(fake.socketPath);
    await d.createNetwork(jobsNetworkSpec('10.213.0.0/28'));
    const id = await d.createContainer('hlg-job-7-ab', jobContainerSpec({ seq: 7, user: 1, version: '0.7.0', runtime: 'runc', slice: 's', dns: [] }));
    const sock = await d.attach(id);
    const waited = d.wait(id, 'next-exit');
    await d.startContainer(id);
    const { stdout } = demuxDockerStream(sock);
    sock.end('héllo bundle');
    const out: Buffer[] = [];
    for await (const c of stdout) out.push(c as Buffer);
    expect(Buffer.concat(out).toString()).toBe('HÉLLO BUNDLE');
    expect(await waited).toBe(0);
    // AutoRemove: gone afterwards
    expect(await d.inspectContainer(id)).toBeNull();
    expect(fake.find('POST', /\/attach$/)[0].query).toEqual({ stream: '1', stdin: '1', stdout: '1', stderr: '1' });
  });

  it('an attach that Docker refuses rejects', async () => {
    const d = createDockerClient(fake.socketPath);
    await expect(d.attach('missing')).rejects.toBeTruthy();
  });

  it('a socket that does not exist is an error, not a hang', async () => {
    const d = createDockerClient(fake.socketPath + '.missing');
    expect(await d.ping()).toBe(false);
    await expect(d.info()).rejects.toThrow(/ENOENT|connect/);
  });
});
