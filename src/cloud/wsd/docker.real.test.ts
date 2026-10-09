/**
 * Opt-in: wsd's containers on the real Docker Engine (spec §13.11, HALUGRAPH_TEST_DOCKER=1; ornio only, run by the
 * operator with the owner's approval, as a member of the docker group — the network checks of the probe also need
 * wsd's firewall, i.e. root). Needs the image halugraph-workspace:<version> (HALUGRAPH_TEST_IMAGE_VERSION).
 * Everything is labelled org.halugraph.test=<run id>, uses uids from uid_base + 900000, and is removed afterwards.
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CloudConfig } from '../contracts';
import { probeWorkspace, runcVersionOk, versionAtLeast } from '../doctor';
import { allocateSubnet, jobContainerSpec, jobsNetworkSpec, LABEL_TEST, workspaceContainerSpec, workspaceNetworkSpec, type ContainerSpec, type DockerClient } from './docker';
import { groupFile, passwdFile } from './passwd';
import { newRunId, realDocker, realSkipReason, removeLabelled, runToEnd, testImageVersion, testSeq } from './testReal';

const reason = realSkipReason('HALUGRAPH_TEST_DOCKER');
const UID_BASE = 2_000_000;
const MIB = 1024 * 1024;

describe.skipIf(reason !== null)(`wsd on the real Docker Engine${reason ? ` — skipped: ${reason}` : ''}`, () => {
  let docker: DockerClient;
  let runId: string;
  let dir: string;
  let version: string;
  const labels = () => ({ [LABEL_TEST]: runId });

  beforeAll(async () => {
    docker = realDocker();
    runId = newRunId();
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-real-docker-'));
    version = testImageVersion();
  });
  afterAll(async () => {
    await removeLabelled(docker, runId);
    await fsp.rm(dir, { recursive: true, force: true });
  });

  /** A workspace-shaped container (own network, the §13.4 options) running `cmd`. */
  async function workspace(i: number, cmd: string[], limits: { pids?: number; memoryBytes?: number; tmpBytes?: number } = {}): Promise<{ seq: number; spec: ContainerSpec }> {
    const seq = testSeq(i);
    const uid = UID_BASE + seq;
    const used = (await docker.listNetworks()).flatMap((n) => (n.IPAM?.Config ?? []).map((c) => c.Subnet ?? '')).filter(Boolean);
    const subnet = allocateSubnet('10.213.0.0/16', used, seq);
    if (!subnet) throw new Error('no free /28');
    await docker.createNetwork(workspaceNetworkSpec({ seq, user: seq, subnet, extraLabels: labels() }));
    const home = path.join(dir, String(seq), 'home');
    const run = path.join(dir, String(seq), 'run');
    await fsp.mkdir(home, { recursive: true });
    await fsp.mkdir(run, { recursive: true });
    if (process.getuid?.() === 0) await fsp.chown(home, uid, uid);
    await fsp.writeFile(path.join(run, 'passwd'), passwdFile(uid, 'realtest'));
    await fsp.writeFile(path.join(run, 'group'), groupFile(uid, 'realtest'));
    const spec = workspaceContainerSpec({
      seq,
      user: seq,
      login: 'realtest',
      uid,
      maxRunningProjects: 1,
      version,
      runtime: 'runc',
      slice: 'halugraph-ws.slice',
      dns: ['1.1.1.1', '9.9.9.9'],
      cpus: 1,
      memoryBytes: limits.memoryBytes ?? 512 * MIB,
      pids: limits.pids ?? 256,
      tmpBytes: limits.tmpBytes ?? 64 * MIB,
      homeSource: home,
      runSource: run,
      extraLabels: labels(),
    });
    spec.Cmd = cmd;
    return { seq, spec };
  }

  it('the engine meets spec §13.4 (Engine ≥ 25, runc fixes, cgroup v2 controllers, AppArmor)', async () => {
    const v = await docker.version();
    const info = await docker.info();
    expect(versionAtLeast(v.Version, '25.0.0')).toBe(true);
    expect(runcVersionOk(v.Components?.find((c) => c.Name === 'runc')?.Version ?? '')).toBe(true);
    expect([info.CgroupVersion, info.MemoryLimit, info.SwapLimit, info.PidsLimit, info.CpuCfsQuota]).toEqual(['2', true, true, true, true]);
    expect(String(info.SecurityOptions)).toContain('name=apparmor');
  });

  it('a fork bomb stays within the pids limit', async () => {
    const { seq, spec } = await workspace(0, ['bash', '-c', 'for i in $(seq 1 2000); do sleep 30 & done 2>/dev/null; cat /sys/fs/cgroup/pids.current; cat /sys/fs/cgroup/pids.max'], { pids: 128 });
    const r = await runToEnd(docker, `hlg-ws-${seq}`, spec, { timeoutMs: 60_000 });
    const [current, max] = r.stdout.trim().split('\n');
    expect(max).toBe('128');
    expect(Number(current)).toBeLessThanOrEqual(128);
  });

  it('a memory hog is OOM-killed inside its own container only', async () => {
    const { seq, spec } = await workspace(1, ['node', '-e', 'const a=[];for(;;)a.push(Buffer.alloc(1<<20,1))'], { memoryBytes: 256 * MIB });
    const r = await runToEnd(docker, `hlg-ws-${seq}`, spec, { timeoutMs: 120_000 });
    expect(r.inspect?.State.OOMKilled).toBe(true);
    expect(r.exitCode).toBe(137);
    expect(await docker.ping()).toBe(true);
  });

  it('a log flood stays within 10 MB (local driver, 5m × 2)', async () => {
    const { seq, spec } = await workspace(2, ['bash', '-c', 'head -c 60000000 /dev/zero | tr "\\0" "x" | fold -w 100']);
    const r = await runToEnd(docker, `hlg-ws-${seq}`, spec, { timeoutMs: 120_000 });
    expect(await docker.logsSize(r.id, 20 * MIB)).toBeLessThanOrEqual(10.5 * MIB);
  });

  it('/tmp fills at its size, the root filesystem is read-only', async () => {
    const { seq, spec } = await workspace(3, ['bash', '-c', 'dd if=/dev/zero of=/tmp/fill bs=1M count=200 2>&1 | tail -1; touch /usr/x 2>&1; touch /etc/x 2>&1; true'], { tmpBytes: 32 * MIB });
    const r = await runToEnd(docker, `hlg-ws-${seq}`, spec, { timeoutMs: 60_000 });
    expect(r.stdout).toMatch(/No space left on device/);
    expect(r.stdout.match(/Read-only file system/g)?.length).toBe(2);
  });

  it('a terminal\'s login shell is bash: SHELL is the account\'s shell in the image\'s /etc/passwd (spec §11.2, §13.4)', async () => {
    const { seq, spec } = await workspace(5, ['/bin/sh', '-c', 'echo "$SHELL"; getent passwd "$(id -u)" | cut -d: -f7; "$SHELL" -l -c \'echo "$BASH"; shopt -q login_shell && echo login\'']);
    const r = await runToEnd(docker, `hlg-ws-${seq}`, spec, { timeoutMs: 60_000 });
    expect(r.stdout.trim().split('\n')).toEqual(['/bin/bash', '/bin/bash', '/bin/bash', 'login']);
  });

  it('the token of a job is in neither the configuration nor docker inspect', async () => {
    const used = (await docker.listNetworks()).flatMap((n) => (n.IPAM?.Config ?? []).map((c) => c.Subnet ?? '')).filter(Boolean);
    if (!(await docker.inspectNetwork('hlg-jobs'))) await docker.createNetwork(jobsNetworkSpec(allocateSubnet('10.213.0.0/16', used, 0)!, labels()));
    const marker = `ghs_${runId}_never_in_inspect`;
    const seq = testSeq(4);
    const spec = jobContainerSpec({ seq, user: seq, version, runtime: 'runc', slice: 'halugraph-ws.slice', dns: ['1.1.1.1'], extraLabels: labels() });
    spec.Cmd = ['bash', '-c', 'cat > /work/in; wc -c < /work/in'];
    const r = await runToEnd(docker, `hlg-job-${seq}-real`, spec, { stdin: Buffer.from(JSON.stringify({ token: marker }) + '\n'), timeoutMs: 60_000 });
    expect(Number(r.stdout.trim())).toBeGreaterThan(marker.length);
    expect(JSON.stringify(r.inspect)).not.toContain(marker);
  });

  it.skipIf(process.getuid?.() !== 0)('the probe workspace: isolated from the host, the LAN and other workspaces; no capabilities (root: needs the firewall)', async () => {
    const config = {
      version,
      docker: { runtime: 'runc', subnetPool: '10.213.0.0/16', dns: ['1.1.1.1', '9.9.9.9'], slice: 'halugraph-ws.slice', uidBase: UID_BASE, wsdSocket: path.join(dir, 'wsd.sock') },
    } as unknown as CloudConfig;
    const { defaultGatewayFromRoute } = await import('../doctor');
    const findings = await probeWorkspace(docker, config, { lanGateway: async () => defaultGatewayFromRoute(await fsp.readFile('/proc/net/route', 'utf8')) }, { runDir: path.join(dir, 'probe') });
    expect(findings.filter((f) => f.status !== 'pass')).toEqual([]);
    expect(findings.length).toBeGreaterThan(10);
  });

  it('cleans up: nothing of this run is left', async () => {
    await removeLabelled(docker, runId);
    expect(await docker.listContainers(`${LABEL_TEST}=${runId}`, true)).toEqual([]);
    expect(await docker.listNetworks(`${LABEL_TEST}=${runId}`)).toEqual([]);
  });
});
