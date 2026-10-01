/**
 * Opt-in: a workspace reaches GitHub and npm (spec §13.11, HALUGRAPH_TEST_NET=1; ornio only, with the owner's
 * approval, as a member of the docker group). Needs halugraph-workspace:<version>; labelled and removed afterwards.
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { allocateSubnet, LABEL_TEST, workspaceContainerSpec, workspaceNetworkSpec, type DockerClient } from './docker';
import { groupFile, passwdFile } from './passwd';
import { newRunId, realDocker, realSkipReason, removeLabelled, runToEnd, testImageVersion, testSeq } from './testReal';

const reason = realSkipReason('HALUGRAPH_TEST_NET');

describe.skipIf(reason !== null)(`a workspace reaches the internet${reason ? ` — skipped: ${reason}` : ''}`, () => {
  let docker: DockerClient;
  let runId: string;
  let dir: string;
  beforeAll(async () => {
    docker = realDocker();
    runId = newRunId();
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-real-net-'));
  });
  afterAll(async () => {
    await removeLabelled(docker, runId);
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('GitHub and npm answer from inside a workspace', async () => {
    const seq = testSeq(0);
    const uid = 2_000_000 + seq;
    const used = (await docker.listNetworks()).flatMap((n) => (n.IPAM?.Config ?? []).map((c) => c.Subnet ?? '')).filter(Boolean);
    await docker.createNetwork(workspaceNetworkSpec({ seq, user: seq, subnet: allocateSubnet('10.213.0.0/16', used, seq)!, extraLabels: { [LABEL_TEST]: runId } }));
    const run = path.join(dir, 'run');
    await fsp.mkdir(path.join(dir, 'home'), { recursive: true });
    await fsp.mkdir(run, { recursive: true });
    await fsp.writeFile(path.join(run, 'passwd'), passwdFile(uid, 'realtest'));
    await fsp.writeFile(path.join(run, 'group'), groupFile(uid, 'realtest'));
    const spec = workspaceContainerSpec({
      seq,
      user: seq,
      login: 'realtest',
      uid,
      maxRunningProjects: 1,
      version: testImageVersion(),
      runtime: 'runc',
      slice: 'halugraph-ws.slice',
      dns: ['1.1.1.1', '9.9.9.9'],
      cpus: 1,
      memoryBytes: 512 * 1024 * 1024,
      pids: 256,
      tmpBytes: 64 * 1024 * 1024,
      homeSource: path.join(dir, 'home'),
      runSource: run,
      extraLabels: { [LABEL_TEST]: runId },
    });
    spec.Cmd = [
      'node',
      '-e',
      `Promise.all(['https://api.github.com/','https://registry.npmjs.org/-/ping','https://github.com/'].map(u=>fetch(u,{headers:{'user-agent':'halugraph-test'}}).then(r=>u+' '+r.status,e=>u+' '+e.message))).then(l=>console.log(l.join('\\n')))`,
    ];
    const r = await runToEnd(docker, `hlg-ws-${seq}`, spec, { timeoutMs: 60_000 });
    expect(r.stdout).toMatch(/^https:\/\/api\.github\.com\/ 200$/m);
    expect(r.stdout).toMatch(/^https:\/\/registry\.npmjs\.org\/-\/ping 200$/m);
    expect(r.stdout).toMatch(/^https:\/\/github\.com\/ 200$/m);
  });
});
