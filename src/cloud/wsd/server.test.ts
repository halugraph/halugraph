import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { EnsureWorkspaceRequest, JobRequest, WorkspaceEndpoint } from '../contracts';
import { makeRng } from '../../shared/testHelpers';
import { startFakeDocker, type FakeDocker } from '../testing/fakeDocker';
import { createWsdClient } from './client';
import { createWsdCore, type WsdCore } from './core';
import { createDockerClient } from './docker';
import { createFirewall } from './firewall';
import { WsdError } from './protocol';
import { groupId, runWsd, startWsd, type RunningWsd } from './server';
import { fakeHost, fakeNetfilter } from './testHost';
import { createVolumeManager, MIB } from './volumes';

const LINUX = process.platform !== 'win32';
const d = LINUX ? describe : describe.skip;
const GIB = 1024 ** 3;
const LIMITS: EnsureWorkspaceRequest['limits'] = { quotaBytes: 64 * MIB, cpus: 4, memoryBytes: 6 * GIB, pids: 2048, maxProjects: 20, maxRunningProjects: 4, maxAttachmentBytes: 50_000_000, tmpBytes: 2 * GIB };
const REQ: EnsureWorkspaceRequest = { user: 1001, seq: 7, login: 'skmp', limits: LIMITS, version: '0.7.0' };
const JOB: JobRequest = { user: 1001, seq: 7, kind: 'push', installationId: 77, repoId: 555, fullName: 'skmp/synth', branch: 'main', userToken: 'ghu_x' };
const EP: WorkspaceEndpoint = { host: '10.213.0.114', port: 7070, key: 'k'.repeat(43), startedAt: '2026-10-01T12:00:00Z', version: '0.7.0' };

/** A core that records calls and answers what the test sets. */
function stubCore() {
  const calls: unknown[][] = [];
  const s = {
    calls,
    jobInput: null as Buffer | null,
    jobInputError: null as Error | null,
    jobBundle: null as Buffer | null,
    fail: null as Error | null,
    core: {} as WsdCore,
  };
  const rec =
    <T>(name: string, value: () => T) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args.filter((a) => !(a instanceof AbortSignal))]);
      if (s.fail) throw s.fail;
      return value();
    };
  s.core = {
    ping: rec('ping', () => ({ version: '0.7.0' })),
    ensureWorkspace: rec('ensureWorkspace', () => EP),
    stopWorkspace: rec('stopWorkspace', () => undefined),
    stopAll: rec('stopAll', () => undefined),
    status: rec('status', () => [{ user: 1001, seq: 7, endpoint: EP, memoryBytes: 5, cpuPercent: 1.5 }]),
    usage: rec('usage', () => ({ bytesUsed: 1, bytesTotal: 2, inodesUsed: 3, inodesTotal: 4 })),
    grow: rec('grow', () => undefined),
    firewallCheck: rec('firewallCheck', () => ({ ok: false, missing: ['iptables -N HLG-IN'] })),
    retire: rec('retire', () => '/var/lib/halugraph-store/images/retired/7-20261001T120000Z.img'),
    firewallTick: async () => [],
    startFirewallLoop: () => () => undefined,
    refusing: () => false,
    close: () => undefined,
    async job(r, input) {
      calls.push(['job', r]);
      if (input) {
        const chunks: Buffer[] = [];
        try {
          for await (const c of input) chunks.push(c as Buffer);
          s.jobInput = Buffer.concat(chunks);
        } catch (e) {
          s.jobInputError = e as Error;
          return { outcome: { ok: false, code: 'failed', error: 'input broken' } };
        }
      }
      if (s.jobBundle) return { outcome: { ok: true, new: 'a'.repeat(40) }, bundle: Readable.from([s.jobBundle]), bundleBytes: s.jobBundle.length } as never;
      return { outcome: { ok: true, old: null, new: 'b'.repeat(40) } };
    },
  };
  return s;
}

async function raw(socketPath: string, data: string | Buffer, opts: { end?: boolean } = { end: true }): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(socketPath);
    const out: Buffer[] = [];
    s.on('data', (c) => out.push(c));
    s.on('close', () => resolve(Buffer.concat(out).toString()));
    s.on('error', reject);
    s.write(data);
    if (opts.end) s.end();
  });
}

d('wsd socket server and client (cloud mode is Linux-only (spec §13))', () => {
  let dir: string;
  let sockPath: string;
  let stub: ReturnType<typeof stubCore>;
  let server: RunningWsd;
  let logs: string[];
  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-wsd-'));
    sockPath = path.join(dir, 'run', 'wsd.sock');
    stub = stubCore();
    logs = [];
    server = await startWsd({ socketPath: sockPath, core: stub.core, log: (l) => logs.push(l), lineTimeoutMs: 300 });
  });
  afterEach(async () => {
    await server.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('listens on a 0660 socket in a 0750 folder', async () => {
    expect((await fsp.stat(path.dirname(sockPath))).mode & 0o777).toBe(0o750);
    const st = await fsp.lstat(sockPath);
    expect(st.isSocket()).toBe(true);
    expect(st.mode & 0o777).toBe(0o660);
  });

  it('every verb round-trips through the client', async () => {
    const c = createWsdClient(sockPath);
    expect(await c.ping()).toEqual({ version: '0.7.0' });
    expect(await c.ensureWorkspace(REQ)).toEqual(EP);
    await c.stopWorkspace(1001, 'idle');
    await c.stopAll('shutdown');
    expect(await c.status()).toEqual([{ user: 1001, seq: 7, endpoint: EP, memoryBytes: 5, cpuPercent: 1.5 }]);
    expect(await c.usage(1001)).toEqual({ bytesUsed: 1, bytesTotal: 2, inodesUsed: 3, inodesTotal: 4 });
    await c.grow(1001, 60);
    expect(await c.firewallCheck()).toEqual({ ok: false, missing: ['iptables -N HLG-IN'] });
    expect(await c.retire(1001)).toBe('7-20261001T120000Z.img');
    expect(stub.calls).toEqual([
      ['ping'],
      ['ensureWorkspace', { user: 1001, seq: 7, login: 'skmp', limits: LIMITS, version: '0.7.0' }],
      ['stopWorkspace', 1001, 'idle'],
      ['stopAll', 'shutdown'],
      ['status'],
      ['usage', 1001],
      ['grow', 1001, 60],
      ['firewallCheck'],
      ['retire', 1001],
    ]);
  });

  it("wsd's refusal codes reach the caller; unexpected errors are 'failed' and logged", async () => {
    const c = createWsdClient(sockPath);
    stub.fail = new WsdError('cloud-store-full', 'halugraph.com is full');
    await expect(c.ensureWorkspace(REQ)).rejects.toMatchObject({ name: 'WsdError', code: 'cloud-store-full', message: 'halugraph.com is full' });
    stub.fail = new Error('boom');
    await expect(c.status()).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/boom/) });
    expect(logs.some((l) => l.includes('boom'))).toBe(true);
  });

  it('refuses malformed requests: paths, image names, Docker options, unknown verbs and fields', async () => {
    const bad = [
      { verb: 'ensure_workspace', ...REQ, image: 'evil:latest' },
      { verb: 'ensure_workspace', ...REQ, login: '../../etc' },
      { verb: 'ensure_workspace', ...REQ, seq: '7' },
      { verb: 'ensure_workspace', ...REQ, limits: { ...LIMITS, privileged: true } },
      { verb: 'ensure_workspace', ...REQ, limits: { ...LIMITS, cpus: 1e9 } },
      { verb: 'ensure_workspace', ...REQ, version: 'latest --privileged' },
      { verb: 'stop_workspace', user: 1001, reason: 'Idle; rm -rf /' },
      { verb: 'usage', user: 1001, path: '/etc/shadow' },
      { verb: 'grow', user: 1001, gb: 0.5 },
      { verb: 'job', ...JOB, branch: 'x:main' },
      { verb: 'job', ...JOB, branch: '+main' },
      { verb: 'job', ...JOB, branch: '-f' },
      { verb: 'job', ...JOB, gitUrl: 'https://evil' },
      { verb: 'exec', cmd: 'sh' },
      { user: 1001 },
    ];
    for (const b of bad) expect(JSON.parse(await raw(sockPath, JSON.stringify(b) + '\n')), JSON.stringify(b)).toMatchObject({ ok: false, code: 'bad-request' });
    expect(JSON.parse(await raw(sockPath, 'not json\n'))).toMatchObject({ ok: false, code: 'bad-request' });
    expect(JSON.parse(await raw(sockPath, 'x'.repeat(70 * 1024) + '\n'))).toMatchObject({ ok: false, code: 'bad-request', error: expect.stringMatching(/too long/) });
    expect(stub.calls).toEqual([]);
  });

  it('a client that never finishes its line is dropped', async () => {
    expect(await raw(sockPath, '{"verb":"pi', { end: false })).toBe('');
  });

  it('push: the bundle goes in frames and arrives byte for byte (seeded random sizes)', async () => {
    const c = createWsdClient(sockPath);
    const rng = makeRng(0xb0d);
    for (let i = 0; i < 6; i++) {
      const size = [0, 1, 1024 * 1024, 1024 * 1024 + 1, 3 * 1024 * 1024 + 17, rng.int(200_000)][i];
      const data = Buffer.from(Array.from({ length: size }, () => rng.int(256)));
      const parts: Buffer[] = [];
      for (let p = 0; p < data.length; ) {
        const n = 1 + rng.int(300_000);
        parts.push(data.subarray(p, p + n));
        p += n;
      }
      const r = await c.job(JOB, Readable.from(parts));
      expect(r.outcome, `seed 0xb0d size ${size}`).toEqual({ ok: true, old: null, new: 'b'.repeat(40) });
      expect(stub.jobInput!.equals(data), `seed 0xb0d size ${size}`).toBe(true);
    }
  });

  it('push: an input that breaks half-way never looks complete to wsd (no end frame)', async () => {
    const c = createWsdClient(sockPath);
    const broken = new Readable({
      read() {
        this.push(Buffer.alloc(100_000, 1));
        this.destroy(new Error('supervisor went away'));
      },
    });
    await expect(c.job(JOB, broken)).rejects.toBeTruthy();
    await new Promise((r) => setTimeout(r, 100));
    expect(stub.jobInputError?.message).toMatch(/end frame|inside a frame/);
    expect(stub.jobInput).toBeNull();
  });

  it('pull: the bundle comes back with exactly the announced size', async () => {
    const c = createWsdClient(sockPath);
    stub.jobBundle = Buffer.from('# v2 git bundle\n' + 'x'.repeat(5000));
    const r = await c.job({ ...JOB, kind: 'pull' }, null);
    expect(r.outcome.ok).toBe(true);
    const chunks: Buffer[] = [];
    for await (const ch of r.bundle!) chunks.push(ch as Buffer);
    expect(Buffer.concat(chunks).equals(stub.jobBundle)).toBe(true);
  });

  it('a stale socket is replaced; a live one or a non-socket is refused', async () => {
    await expect(startWsd({ socketPath: sockPath, core: stub.core })).rejects.toThrow(/another wsd/);
    const other = path.join(dir, 'file.sock');
    await fsp.writeFile(other, 'x');
    await expect(startWsd({ socketPath: other, core: stub.core })).rejects.toThrow(/not a socket/);
    // a socket left behind by a dead process
    const stale = path.join(dir, 'stale', 'wsd.sock');
    await fsp.mkdir(path.dirname(stale));
    const s = net.createServer();
    await new Promise<void>((r) => s.listen(stale, () => r()));
    await new Promise<void>((r) => {
      // close without unlinking: simulate a crash by keeping the file
      (s as unknown as { _handle: { close(): void } | null })._handle?.close();
      r();
    });
    const again = await startWsd({ socketPath: stale, core: stub.core });
    expect(await createWsdClient(stale).ping()).toEqual({ version: '0.7.0' });
    await again.close();
    s.close();
  });

  it('a client without wsd gets a clear error', async () => {
    await expect(createWsdClient(path.join(dir, 'none.sock')).ping()).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/not reachable/) });
  });
});

d('client → server → core against the fake Docker Engine (cloud mode is Linux-only (spec §13))', () => {
  let fake: FakeDocker;
  let dir: string;
  let server: RunningWsd;
  beforeEach(async () => {
    fake = await startFakeDocker();
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-wsd-'));
  });
  afterEach(async () => {
    await server?.close();
    await fake.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('starts, reports and stops a workspace', async () => {
    const store = { images: path.join(dir, 'images'), mounts: path.join(dir, 'mnt'), preallocate: true, budgetGb: 600, overcommit: 2, hostMinFreeGb: 100 };
    const host = fakeHost();
    const core = createWsdCore({
      config: {
        docker: { runtime: 'runc', subnetPool: '10.213.0.0/16', dns: ['1.1.1.1'], slice: 'halugraph-ws.slice', uidBase: 2000000, codexSandbox: 'none', wsdSocket: '' },
        store,
        limits: { quotaGb: 50, cpus: 4, memoryGb: 6, pids: 2048, tmpGb: 2, maxProjects: 20, maxRunningProjects: 4, maxAttachmentMb: 50 },
        limitsMax: { quotaGb: 200, cpus: 8, memoryGb: 12, pids: 8192, maxProjects: 100, maxRunningProjects: 8 },
        version: '0.7.0',
      },
      clock: { now: () => 0 },
      docker: createDockerClient(fake.socketPath),
      volumes: createVolumeManager({ store, uidBase: 2000000, runner: host.runner, probe: host.probe, expectedOwner: process.getuid!(), clock: { now: () => 0 } }),
      firewall: createFirewall({ runner: fakeNetfilter().runner, extraBlocked: [], hostAddresses: () => [] }),
      jobs: null,
      runDir: path.join(dir, 'run'),
      chownKey: false,
    });
    server = await startWsd({ socketPath: path.join(dir, 'run', 'wsd.sock'), core });
    const c = createWsdClient(path.join(dir, 'run', 'wsd.sock'));
    const ep = await c.ensureWorkspace(REQ);
    expect(ep.host).toBe('10.213.0.114');
    expect((await c.status()).map((r) => r.seq)).toEqual([7]);
    expect(await c.firewallCheck()).toEqual({ ok: true, missing: [] });
    await c.stopWorkspace(1001, 'idle');
    expect(await c.status()).toEqual([]);
    await expect(c.job(JOB, Readable.from([Buffer.from('x')]))).rejects.toMatchObject({ code: 'not-configured' });
  });
});

describe('wsd entry point', () => {
  it('reads the halugraph group id', () => {
    expect(groupId('root:x:0:\nhalugraph:x:998:www-data\n', 'halugraph')).toBe(998);
    expect(groupId('root:x:0:\nhalugraphx:x:5:\n', 'halugraph')).toBeNull();
    expect(groupId('', 'halugraph')).toBeNull();
  });

  it('refuses unknown arguments, other platforms and non-root users', async () => {
    const err = process.stderr.write;
    const lines: string[] = [];
    process.stderr.write = ((s: string) => {
      lines.push(String(s));
      return true;
    }) as typeof process.stderr.write;
    try {
      expect(await runWsd(['--bogus'])).toBe(2);
      if (process.platform !== 'linux') expect(await runWsd([])).toBe(1);
      else if (process.getuid?.() !== 0) {
        expect(await runWsd(['--config', '/nonexistent/cloud.yaml'])).toBe(1);
        expect(lines.join('')).toMatch(/must run as root/);
      }
    } finally {
      process.stderr.write = err;
    }
  });
});
