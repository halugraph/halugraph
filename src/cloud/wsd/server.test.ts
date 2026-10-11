import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { BlockedHostRow, EnsureWorkspaceRequest, JobRequest, WorkspaceEndpoint } from '../contracts';
import { makeRng } from '../../shared/testHelpers';
import { startFakeDocker, type FakeDocker } from '../testing/fakeDocker';
import { createWsdClient } from './client';
import { createWsdCore, type WsdCore } from './core';
import { createDockerClient } from './docker';
import { createFirewall } from './firewall';
import { adminSocketPath, WsdError, type MaintenanceRow, type WsdEndpoint } from './protocol';
import { githubAppKey, groupId, installCrashGuards, runWsd, serveWsd, startWsd, stopSignals, type RunningWsd } from './server';
import { fakeHost, fakeNetfilter } from './testHost';
import { createVolumeManager, MIB } from './volumes';

const LINUX = process.platform !== 'win32';
const d = LINUX ? describe : describe.skip;
const GIB = 1024 ** 3;
const LIMITS: EnsureWorkspaceRequest['limits'] = { quotaBytes: 64 * MIB, cpus: 4, memoryBytes: 6 * GIB, pids: 2048, maxProjects: 20, maxRunningProjects: 4, maxAttachmentBytes: 50_000_000, tmpBytes: 2 * GIB };
const REQ: EnsureWorkspaceRequest = { user: 1001, seq: 7, login: 'skmp', limits: LIMITS, version: '0.7.0' };
const JOB: JobRequest = { user: 1001, seq: 7, kind: 'push', installationId: 77, repoId: 555, fullName: 'skmp/synth', branch: 'main', userToken: 'ghu_x' };
const EP: WorkspaceEndpoint = { host: '10.213.0.114', port: 7070, key: 'k'.repeat(43), startedAt: '2026-10-01T12:00:00Z', version: '0.7.0' };
const EP_STARTED: WsdEndpoint = { ...EP, volume: { created: true } };

/** A core that records calls and answers what the test sets. */
function stubCore() {
  const calls: unknown[][] = [];
  const s = {
    calls,
    jobInput: null as Buffer | null,
    jobInputError: null as Error | null,
    jobBundle: null as Buffer | null,
    jobOutcome: null as Record<string, unknown> | null,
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
    // a ping without maintenance rows (an older wsd's answer); tests that need them set their own
    ping: rec('ping', () => ({ version: '0.7.0' })) as WsdCore['ping'],
    ensureWorkspace: rec('ensureWorkspace', () => EP_STARTED),
    stopWorkspace: rec('stopWorkspace', () => undefined),
    stopAll: rec('stopAll', () => undefined),
    status: rec('status', () => [{ user: 1001, seq: 7, endpoint: EP, memoryBytes: 5, cpuPercent: 1.5 }]),
    usage: rec('usage', () => ({ bytesUsed: 1, bytesTotal: 2, inodesUsed: 3, inodesTotal: 4 })),
    grow: rec('grow', () => undefined),
    firewallCheck: rec('firewallCheck', () => ({ ok: false, missing: ['iptables -N HLG-IN'] })),
    retire: rec('retire', () => '/var/lib/halugraph-store/images/retired/7-20261001T120000Z.img'),
    volumeCheck: rec('volumeCheck', () => ({ seq: 7, outcome: 'repaired' as const, output: 'Pass 1: Checking inodes\nFIXED' })),
    volumeShrink: rec('volumeShrink', () => ({ seq: 7 })),
    sweepJobs: rec('sweepJobs', () => 0),
    shutdown: async () => undefined,
    firewallTick: async () => [],
    shapingTick: async () => [],
    startFirewallLoop: () => () => undefined,
    refusing: () => false,
    close: () => undefined,
    async job(r, input) {
      calls.push(['job', r]);
      if (s.jobOutcome) return { outcome: s.jobOutcome, ...(s.jobBundle ? { bundle: Readable.from([s.jobBundle]), bundleBytes: s.jobBundle.length } : {}) } as never;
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

  it('listens on a 0660 socket in a 0751 folder (halugraph AI, spec §13.17: others may traverse to ws/<n>/ai/, list nothing)', async () => {
    expect((await fsp.stat(path.dirname(sockPath))).mode & 0o777).toBe(0o751);
    const st = await fsp.lstat(sockPath);
    expect(st.isSocket()).toBe(true);
    expect(st.mode & 0o777).toBe(0o660);
    // ws/ next to it: 0711
    expect((await fsp.lstat(path.join(path.dirname(sockPath), 'ws'))).mode & 0o777).toBe(0o711);
  });

  it('(halugraph AI) a ws/ that is there with 0700 (wsd\'s UMask=0077, an older wsd) is 0711 once the socket accepts; a folder at 0750 becomes 0751', async () => {
    await server.close();
    const run = path.dirname(sockPath);
    await fsp.chmod(path.join(run, 'ws'), 0o700);
    await fsp.chmod(run, 0o750);
    server = await startWsd({ socketPath: sockPath, core: stub.core, log: (l) => logs.push(l), lineTimeoutMs: 300 });
    expect((await fsp.lstat(path.join(run, 'ws'))).mode & 0o777).toBe(0o711);
    expect((await fsp.stat(run)).mode & 0o777).toBe(0o751);
    expect(await createWsdClient(sockPath).ping()).toEqual({ version: '0.7.0' });
    // the admin socket leaves both as the gateway socket made them
    await fsp.chmod(path.join(run, 'ws'), 0o700);
    const admin = await startWsd({ socketPath: adminSocketPath(sockPath), core: stub.core, scope: 'admin' });
    try {
      expect((await fsp.lstat(path.join(run, 'ws'))).mode & 0o777).toBe(0o700);
      expect((await fsp.stat(run)).mode & 0o777).toBe(0o751);
    } finally {
      await admin.close();
    }
  });

  it('(halugraph AI) a run folder without ws/ gets one (0711) before the socket listens', async () => {
    const fresh = path.join(dir, 'fresh', 'wsd.sock');
    const order: string[] = [];
    const watcher = setInterval(() => {
      const ws = fs.existsSync(path.join(path.dirname(fresh), 'ws'));
      const sock = fs.existsSync(fresh);
      if (sock && !order.includes('socket')) order.push(ws ? 'socket after ws' : 'socket before ws');
    }, 1);
    const s = await startWsd({ socketPath: fresh, core: stub.core });
    clearInterval(watcher);
    try {
      expect((await fsp.lstat(path.join(path.dirname(fresh), 'ws'))).mode & 0o777).toBe(0o711);
      expect(order.includes('socket before ws')).toBe(false);
    } finally {
      await s.close();
    }
  });

  it('every gateway verb round-trips through the client (ensure_workspace with what happened to the volume)', async () => {
    const c = createWsdClient(sockPath);
    expect(await c.ping()).toEqual({ version: '0.7.0' });
    expect(await c.ensureWorkspace(REQ)).toEqual(EP_STARTED);
    await c.stopWorkspace(1001, 'idle');
    await c.stopAll('shutdown');
    expect(await c.status()).toEqual([{ user: 1001, seq: 7, endpoint: EP, memoryBytes: 5, cpuPercent: 1.5 }]);
    expect(await c.usage(1001)).toEqual({ bytesUsed: 1, bytesTotal: 2, inodesUsed: 3, inodesTotal: 4 });
    expect(await c.firewallCheck()).toEqual({ ok: false, missing: ['iptables -N HLG-IN'] });
    expect(stub.calls).toEqual([
      ['ping'],
      ['ensureWorkspace', { user: 1001, seq: 7, login: 'skmp', limits: LIMITS, version: '0.7.0' }],
      ['stopWorkspace', 1001, 'idle'],
      ['stopAll', 'shutdown'],
      ['status'],
      ['usage', 1001],
      ['firewallCheck'],
    ]);
    // the volume events are optional and checked: garbage is dropped, never passed on
    stub.core.ensureWorkspace = async () => ({ ...EP, volume: { created: 'yes', grownToGb: -1, extra: 1 } }) as never;
    expect(await c.ensureWorkspace(REQ)).toEqual({ ...EP, volume: {} });
    stub.core.ensureWorkspace = async () => ({ ...EP, volume: { grownToGb: 60 } });
    expect(await c.ensureWorkspace(REQ)).toEqual({ ...EP, volume: { grownToGb: 60 } });
  });

  it('firewall_check carries the blocked hosts (spec §13.4 extra_blocked_hosts); the client keeps well-formed rows only', async () => {
    const rows: BlockedHostRow[] = [
      { name: 'fg.nilware.io', addresses: ['194.154.32.138'], status: 'ok', resolvedAt: '2026-10-02T12:00:00.000Z', checkedAt: '2026-10-02T12:01:00.000Z' },
      { name: 'tkd.nilware.io', addresses: ['2.86.135.216'], status: 'failed', resolvedAt: '2026-10-01T11:00:00.000Z', checkedAt: '2026-10-02T12:01:00.000Z', error: 'queryA ETIMEOUT tkd.nilware.io', stale: true },
      { name: 'gone.example', addresses: [], status: 'none', resolvedAt: null, checkedAt: '2026-10-02T12:01:00.000Z', error: 'ENOTFOUND', ignored: ['127.0.0.1'] },
    ];
    stub.core.firewallCheck = async () => ({ ok: true, missing: [], blockedHosts: rows });
    expect(await createWsdClient(sockPath).firewallCheck()).toEqual({ ok: true, missing: [], blockedHosts: rows });
    // what does not look like a row wsd writes is dropped (doctor then fails the name as not reported)
    const junk = [
      { ...rows[0], addresses: ['194.154.32.138/0'] },
      { ...rows[0], name: 'not a host' },
      { ...rows[0], status: 'great' },
      { ...rows[0], resolvedAt: 5 },
      'fg.nilware.io',
      null,
    ];
    stub.core.firewallCheck = async () => ({ ok: true, missing: [], blockedHosts: [...junk, rows[1]] as never });
    expect(await createWsdClient(sockPath).firewallCheck()).toEqual({ ok: true, missing: [], blockedHosts: [rows[1]] });
  });

  it('the gateway socket does not serve the host-only verbs (retire, grow, volume_check, volume_shrink)', async () => {
    for (const b of [
      { verb: 'retire', user: 1001 },
      { verb: 'grow', user: 1001, gb: 60 },
      { verb: 'volume_check', user: 1001, repair: true },
      { verb: 'volume_shrink', user: 1001, gb: 20 },
    ]) {
      expect(JSON.parse(await raw(sockPath, JSON.stringify(b) + '\n')), b.verb).toMatchObject({ ok: false, code: 'bad-request', error: expect.stringMatching(/admin socket/) });
    }
    const c = createWsdClient(sockPath);
    await expect(c.retire(1001)).rejects.toMatchObject({ code: 'bad-request' });
    await expect(c.grow(1001, 60)).rejects.toMatchObject({ code: 'bad-request' });
    await expect(c.volumeCheck(1001, true)).rejects.toMatchObject({ code: 'bad-request' });
    expect(stub.calls).toEqual([]);
  });

  it('the admin socket (root:root 0600) serves the host-only verbs and every other; the folder keeps its mode', async () => {
    const adminPath = adminSocketPath(sockPath);
    expect(adminPath).toBe(path.join(path.dirname(sockPath), 'admin.sock'));
    const admin = await startWsd({ socketPath: adminPath, core: stub.core, scope: 'admin' });
    try {
      expect((await fsp.lstat(adminPath)).mode & 0o777).toBe(0o600);
      expect((await fsp.stat(path.dirname(sockPath))).mode & 0o777).toBe(0o751);
      expect((await fsp.lstat(sockPath)).mode & 0o777).toBe(0o660);
      const c = createWsdClient(adminPath);
      await c.grow(1001, 60);
      expect(await c.retire(1001)).toBe('7-20261001T120000Z.img');
      expect(await c.volumeCheck(1001, true)).toEqual({ seq: 7, outcome: 'repaired', output: 'Pass 1: Checking inodes\nFIXED' });
      expect(await c.volumeCheck(1001, false, { stop: true })).toMatchObject({ outcome: 'repaired' });
      expect(await c.volumeShrink(1001, 20)).toEqual({ seq: 7 });
      expect(await c.firewallCheck()).toEqual({ ok: false, missing: ['iptables -N HLG-IN'] });
      expect(await c.volumeCheck(1001, true, { stop: true, hours: 48 })).toMatchObject({ outcome: 'repaired' });
      expect(await c.volumeShrink(1001, 20, { hours: 6 })).toEqual({ seq: 7 });
      expect(stub.calls).toEqual([
        ['grow', 1001, 60],
        ['retire', 1001],
        ['volumeCheck', 1001, true, false, undefined],
        ['volumeCheck', 1001, false, true, undefined],
        ['volumeShrink', 1001, 20, false, undefined],
        ['firewallCheck'],
        ['volumeCheck', 1001, true, true, 48],
        ['volumeShrink', 1001, 20, false, 6],
      ]);
      for (const b of [{ verb: 'volume_check', user: 1001 }, { verb: 'volume_check', user: 1001, repair: 'yes' }, { verb: 'volume_shrink', user: 1001, gb: 0 }, { verb: 'volume_shrink', user: 1001, gb: 20, path: '/x' }]) {
        expect(JSON.parse(await raw(adminPath, JSON.stringify(b) + '\n')), JSON.stringify(b)).toMatchObject({ ok: false, code: 'bad-request' });
      }
    } finally {
      await admin.close();
    }
    // closing the admin socket leaves the gateway's
    expect(await createWsdClient(sockPath).ping()).toEqual({ version: '0.7.0' });
  });

  it('a pre-opened connection (a CLI that connects as root, then drops its privileges) carries one request', async () => {
    const sock = await new Promise<net.Socket>((resolve, reject) => {
      const s = net.createConnection(sockPath);
      s.once('connect', () => resolve(s));
      s.once('error', reject);
    });
    const c = createWsdClient(sockPath, { connection: sock });
    expect(await c.ping()).toEqual({ version: '0.7.0' });
    expect(sock.destroyed).toBe(true); // it was this connection that carried the request
    // the next call opens its own connection
    expect(await c.status()).toHaveLength(1);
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
      { verb: 'retire', user: 1001 },
      { verb: 'volume_check', user: 1001, repair: true },
      { verb: 'job', ...JOB, branch: 'x:main' },
      { verb: 'job', ...JOB, branch: '+main' },
      { verb: 'job', ...JOB, branch: '-f' },
      { verb: 'job', ...JOB, gitUrl: 'https://evil' },
      { verb: 'job', ...JOB, sourceBranch: '+main' },
      { verb: 'job', ...JOB, kind: 'pull', sourceBranch: 'main' },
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

  it('push as a new branch: sourceBranch reaches wsd; the job request carries exactly the contract fields', async () => {
    const c = createWsdClient(sockPath);
    const asNew: JobRequest = { ...JOB, branch: 'halugraph/20261001-1230', sourceBranch: 'feature/ä' };
    expect((await c.job({ ...asNew, extra: 'dropped' } as JobRequest, Readable.from([Buffer.from('b')]))).outcome).toEqual({ ok: true, old: null, new: 'b'.repeat(40) });
    expect(stub.calls).toEqual([['job', asNew]]);
    await c.job(JOB, Readable.from([Buffer.from('b')]));
    expect(stub.calls[1]).toEqual(['job', JOB]);
  });

  it('import with branch "": the default branch the job found comes back as outcome.branch; an outcome is checked like a job result', async () => {
    const c = createWsdClient(sockPath);
    stub.jobBundle = Buffer.from('# v2 git bundle\nxyz');
    stub.jobOutcome = { ok: true, new: 'a'.repeat(40), branch: 'trunk' };
    const r = await c.job({ ...JOB, kind: 'import', branch: '' }, null);
    expect(r.outcome).toEqual({ ok: true, new: 'a'.repeat(40), branch: 'trunk' });
    for await (const ch of r.bundle!) void ch;
    // an import that does not name the branch, or garbage, is a failure (and its bundle is not handed on)
    stub.jobOutcome = { ok: true, new: 'a'.repeat(40) };
    expect(await c.job({ ...JOB, kind: 'import', branch: '' }, null)).toEqual({ outcome: { ok: false, code: 'failed', error: expect.stringMatching(/branch/) } });
    stub.jobBundle = null;
    stub.jobOutcome = { ok: false, code: 'evil', error: 'x\ny', old: 'nope', branch: '-f' };
    expect((await c.job(JOB, Readable.from([Buffer.from('b')]))).outcome).toEqual({ ok: false, code: 'failed', error: 'x y' });
    stub.jobOutcome = { ok: 'yes' };
    expect((await c.job(JOB, Readable.from([Buffer.from('b')]))).outcome).toMatchObject({ ok: false, code: 'failed' });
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

  it('ping names the protocol and the maintenance under way (checked); a wsd that does not report it answers without', async () => {
    const c = createWsdClient(sockPath);
    expect(JSON.parse(await raw(sockPath, '{"verb":"ping"}\n'))).toEqual({ ok: true, version: '0.7.0', protocol: 3 });
    const row = { seq: 7, verb: 'volume_shrink', since: '2026-10-01T12:00:00.000Z', running: true };
    stub.core.ping = async () => ({ version: '0.7.0', maintenance: [row, { seq: 'x' }] }) as never;
    expect(JSON.parse(await raw(sockPath, '{"verb":"ping"}\n'))).toMatchObject({ ok: true, protocol: 3, maintenance: [row, { seq: 'x' }] });
    expect(await c.ping()).toEqual({ version: '0.7.0', maintenance: [row] });
  });

  it('"maintenance" reaches the client as its own code, distinct from "busy"', async () => {
    const c = createWsdClient(sockPath);
    stub.fail = new WsdError('maintenance', 'your workspace is under maintenance — try again in a few minutes');
    await expect(c.ensureWorkspace(REQ)).rejects.toMatchObject({ code: 'maintenance' });
    stub.fail = new WsdError('busy', 'docker.subnet_pool has no free /28');
    await expect(c.ensureWorkspace(REQ)).rejects.toMatchObject({ code: 'busy' });
  });

  it('once it stops listening: no new connection, and a line that arrives on an earlier one is refused (busy, stopping)', async () => {
    const p = path.join(dir, 'run', 'stopping.sock');
    const own = await startWsd({ socketPath: p, core: stub.core, lineTimeoutMs: 30_000 });
    try {
      const early = net.createConnection(p);
      await new Promise<void>((r, j) => early.once('connect', () => r()).once('error', j));
      const answer = new Promise<string>((resolve) => {
        const out: Buffer[] = [];
        early.on('data', (c) => out.push(c));
        early.on('close', () => resolve(Buffer.concat(out).toString()));
      });
      // a later connection's answer means the earlier one was accepted (the backlog is first in, first out)
      expect(await createWsdClient(p).ping()).toEqual({ version: '0.7.0' });
      await own.stopListening();
      await expect(createWsdClient(p).ping()).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/not reachable/) });
      early.end('{"verb":"status"}\n');
      expect(JSON.parse(await answer)).toMatchObject({ ok: false, code: 'busy', error: expect.stringMatching(/stopping/) });
      expect(stub.calls).toEqual([['ping']]);
    } finally {
      await own.close();
    }
  });

  it('the admin socket while wsd waits for its maintenance: it stays and answers ping only (rows + stopping: true); everything else is busy', async () => {
    const p = path.join(dir, 'run', 'admin.sock');
    const admin = await startWsd({ socketPath: p, core: stub.core, scope: 'admin', lineTimeoutMs: 30_000 });
    try {
      const row: MaintenanceRow = { seq: 7, verb: 'volume_shrink', since: '2026-10-01T12:00:00.000Z', running: true };
      stub.core.ping = async () => ({ version: '0.7.0', maintenance: [row] });
      // serving: no stopping flag at all (an absent flag means wsd serves)
      expect(JSON.parse(await raw(p, '{"verb":"ping"}\n'))).toEqual({ ok: true, version: '0.7.0', protocol: 3, maintenance: [row] });
      expect(await createWsdClient(p).ping()).toEqual({ version: '0.7.0', maintenance: [row] });
      // a connection opened before the stop, its line sent after it
      const early = net.createConnection(p);
      await new Promise<void>((r, j) => early.once('connect', () => r()).once('error', j));
      const earlyAnswer = new Promise<string>((resolve) => {
        const out: Buffer[] = [];
        early.on('data', (c) => out.push(c));
        early.on('close', () => resolve(Buffer.concat(out).toString()));
      });
      await createWsdClient(p).ping(); // the early connection was accepted (first in, first out)
      await admin.pingOnly();
      // the socket stays: release.sh, doctor and the operator see what wsd waits for
      expect((await fsp.lstat(p)).isSocket()).toBe(true);
      expect(JSON.parse(await raw(p, '{"verb":"ping"}\n'))).toEqual({ ok: true, version: '0.7.0', protocol: 3, maintenance: [row], stopping: true });
      expect(await createWsdClient(p).ping()).toEqual({ version: '0.7.0', maintenance: [row], stopping: true });
      // nothing else: not even a read-only verb, and never a new maintenance
      for (const line of ['{"verb":"status"}', '{"verb":"firewall_check"}', '{"verb":"volume_check","user":1001,"repair":false}', '{"verb":"retire","user":1001}']) {
        expect(JSON.parse(await raw(p, line + '\n')), line).toEqual({ ok: false, code: 'busy', error: expect.stringMatching(/wsd is stopping/) });
      }
      early.end('{"verb":"usage","user":1001}\n');
      expect(JSON.parse(await earlyAnswer)).toMatchObject({ ok: false, code: 'busy' });
      // a malformed line is no ping either
      expect(JSON.parse(await raw(p, '{"verb":"ping","x":1}\n'))).toMatchObject({ ok: false, code: 'busy' });
      expect(stub.calls.filter((c) => c[0] !== 'ping')).toEqual([]);
      await admin.close();
      expect(await fsp.lstat(p).catch(() => null)).toBeNull();
      await expect(createWsdClient(p).ping()).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/not reachable/) });
    } finally {
      await admin.close();
    }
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

  it('SIGTERM during a shrink (release.sh, systemctl restart): wsd stops serving and waits — admin.sock answers ping only — resize2fs runs to its end, then wsd goes', async () => {
    const store = { images: path.join(dir, 'images'), mounts: path.join(dir, 'mnt'), preallocate: true, budgetGb: 600, overcommit: 2, hostMinFreeGb: 100 };
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const reachedP = new Promise<void>((r) => (reached = r));
    const dump = `Inode count: 262144\nBlock count: 524288\nFree blocks: 500000\nFree inodes: 262000\nBlock size: 4096\n`;
    const host = fakeHost({ dumpe2fs: dump, gate: (f, a) => (f === 'resize2fs' && a[0].endsWith('.img') ? (reached(), released) : undefined) });
    const logs: string[] = [];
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
      log: (l) => logs.push(l),
    });
    const socketPath = path.join(dir, 'run', 'wsd.sock');
    let stop!: () => void;
    const until = new Promise<void>((r) => (stop = r));
    const order: string[] = [];
    let done = false;
    const serving = serveWsd({
      core,
      firewall: { install: async () => [] },
      jobs: { stopAll: async () => void order.push('jobs-stopped') },
      commands: { terminateAll: async () => (order.push(`commands-ended after ${host.runner.lines().at(-1)}`), 0) },
      socketPath,
      log: (l) => logs.push(l),
      until,
    }).then(() => (done = true));
    const gw = createWsdClient(socketPath);
    await vi.waitFor(async () => expect((await gw.ping()).version).toBe('0.7.0'), { timeout: 10_000, interval: 20 });
    await gw.ensureWorkspace({ ...REQ, limits: { ...LIMITS, quotaBytes: 2 * GIB } });
    const shrinking = createWsdClient(adminSocketPath(socketPath)).volumeShrink(1001, 1, { stop: true });
    await reachedP;
    expect((await gw.ping()).maintenance).toEqual([expect.objectContaining({ seq: 7, verb: 'volume_shrink', running: true })]);
    stop(); // SIGTERM
    await vi.waitFor(async () => expect(await gw.ping().then(() => 'up', () => 'gone')).toBe('gone'), { timeout: 10_000, interval: 20 });
    // the admin socket stays while wsd waits: ping says what it waits for (release.sh, doctor, the operator), nothing else is served
    const admin = createWsdClient(adminSocketPath(socketPath));
    expect(await admin.ping()).toEqual({ version: '0.7.0', maintenance: [expect.objectContaining({ seq: 7, verb: 'volume_shrink', running: true })], stopping: true });
    await expect(admin.status()).rejects.toMatchObject({ code: 'busy', message: expect.stringMatching(/stopping/) });
    await expect(admin.volumeCheck(1001, false, { stop: true })).rejects.toMatchObject({ code: 'busy' });
    await vi.waitFor(() => expect(logs.some((l) => /waiting for volume_shrink of workspace 7/.test(l))).toBe(true), { timeout: 10_000, interval: 20 });
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(done).toBe(false);
    expect(order).toEqual([]); // nothing ends while resize2fs runs
    release();
    // the CLI still gets its answer over the connection it opened before the stop
    expect(await shrinking).toEqual({ seq: 7 });
    await serving;
    expect(order).toEqual(['jobs-stopped', `commands-ended after truncate -s 1G ${path.join(store.images, '7.img')}`]);
    // gone once wsd is: the admin socket too
    await expect(admin.ping()).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/not reachable/) });
  });
});

d('serveWsd: what runWsd does once it has its parts (cloud mode is Linux-only (spec §13))', () => {
  it('firewall first, leftover jobs swept, both sockets, the loop; on stop: running jobs end (tokens revoked), sockets go', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-wsd-serve-'));
    try {
      const stub = stubCore();
      const order: string[] = [];
      stub.core.sweepJobs = async () => (order.push('sweep'), 2);
      stub.core.startFirewallLoop = () => (order.push('loop'), () => void order.push('loop-stopped'));
      let stop!: () => void;
      const until = new Promise<void>((r) => (stop = r));
      const logs: string[] = [];
      const socketPath = path.join(dir, 'run', 'wsd.sock');
      stub.core.shutdown = async () => void order.push('maintenance-done');
      const serving = serveWsd({
        core: stub.core,
        volumes: { prepare: async () => void order.push('dirs') },
        firewall: { install: async () => (order.push('firewall'), []) },
        jobs: { stopAll: async () => void order.push('jobs-stopped') },
        commands: { terminateAll: async () => (order.push('commands-ended'), 0) },
        socketPath,
        log: (l) => logs.push(l),
        until,
      });
      for (let i = 0; i < 100 && !order.includes('loop'); i++) await new Promise((r) => setTimeout(r, 10));
      // the mount folder narrowed at once (an upgrade from 0711 must not wait for the next workspace start)
      expect(order).toEqual(['firewall', 'dirs', 'sweep', 'loop']);
      expect(await createWsdClient(socketPath).ping()).toEqual({ version: '0.7.0' });
      expect(await createWsdClient(adminSocketPath(socketPath)).retire(1001)).toBe('7-20261001T120000Z.img');
      await expect(createWsdClient(socketPath).retire(1001)).rejects.toMatchObject({ code: 'bad-request' });
      expect(logs.some((l) => /2 job container\(s\) of an earlier wsd/.test(l))).toBe(true);
      stop();
      await serving;
      // the maintenance first (resize2fs is never cut short), the firewall loop keeps guarding meanwhile
      expect(order).toEqual(['firewall', 'dirs', 'sweep', 'loop', 'maintenance-done', 'loop-stopped', 'jobs-stopped', 'commands-ended']);
      await expect(createWsdClient(socketPath).ping()).rejects.toMatchObject({ code: 'failed' });
      await expect(createWsdClient(adminSocketPath(socketPath)).ping()).rejects.toMatchObject({ code: 'failed' });
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('the first network limits round begins after the sweep and before the sockets open (spec §13.4: a workspace a crashed wsd left mid-start is checked before it is listed); a stop drains the starts before terminateAll', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-wsd-serve-'));
    try {
      const stub = stubCore();
      const order: string[] = [];
      const socketPath = path.join(dir, 'run', 'wsd.sock');
      const socketAtRound: boolean[] = [];
      stub.core.sweepJobs = async () => (order.push('sweep'), 0);
      stub.core.startFirewallLoop = () => (order.push('loop'), () => void order.push('loop-stopped'));
      stub.core.shapingTick = async () => (order.push('caps-round'), socketAtRound.push(fs.existsSync(socketPath)), []);
      // the drain (starts in flight, the caps round) holds the stop until it is done
      let drained!: () => void;
      const draining = new Promise<void>((r) => (drained = r));
      stub.core.shutdown = async () => {
        order.push('drain-begins');
        await draining;
        order.push('drained');
      };
      let stop!: () => void;
      const until = new Promise<void>((r) => (stop = r));
      const serving = serveWsd({
        core: stub.core,
        volumes: { prepare: async () => void order.push('dirs') },
        firewall: { install: async () => (order.push('firewall'), []) },
        jobs: { stopAll: async () => void order.push('jobs-stopped') },
        commands: { terminateAll: async () => (order.push('commands-ended'), 0) },
        socketPath,
        log: () => undefined,
        until,
      });
      for (let i = 0; i < 100 && !order.includes('loop'); i++) await new Promise((r) => setTimeout(r, 10));
      expect(order).toEqual(['firewall', 'dirs', 'sweep', 'caps-round', 'loop']);
      expect(socketAtRound).toEqual([false]);
      expect(fs.existsSync(socketPath)).toBe(true);
      stop();
      for (let i = 0; i < 100 && !order.includes('drain-begins'); i++) await new Promise((r) => setTimeout(r, 10));
      await new Promise((r) => setTimeout(r, 30));
      expect(order.slice(5)).toEqual(['drain-begins']);
      drained();
      await serving;
      expect(order).toEqual(['firewall', 'dirs', 'sweep', 'caps-round', 'loop', 'drain-begins', 'drained', 'loop-stopped', 'jobs-stopped', 'commands-ended']);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('a first network limits round that fails is logged; wsd still serves', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-wsd-serve-'));
    try {
      const stub = stubCore();
      stub.core.shapingTick = async () => {
        throw new Error('Docker does not answer');
      };
      let stop!: () => void;
      const until = new Promise<void>((r) => (stop = r));
      const logs: string[] = [];
      const socketPath = path.join(dir, 'wsd.sock');
      const serving = serveWsd({ core: stub.core, firewall: { install: async () => [] }, jobs: null, socketPath, log: (l) => logs.push(l), until });
      await vi.waitFor(async () => expect(await createWsdClient(socketPath).ping()).toEqual({ version: '0.7.0' }), { timeout: 10_000, interval: 20 });
      expect(logs).toContain('wsd: the first network limits round failed: Docker does not answer');
      stop();
      await serving;
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('the blocked host names are read back and looked up before the first firewall install (a restart keeps blocking them)', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-wsd-serve-'));
    try {
      const stub = stubCore();
      const order: string[] = [];
      stub.core.sweepJobs = async () => (order.push('sweep'), 0);
      stub.core.startFirewallLoop = () => (order.push('loop'), () => undefined);
      stub.core.firewallTick = async () => (order.push('tick'), []);
      let stop!: () => void;
      const until = new Promise<void>((r) => (stop = r));
      const serving = serveWsd({
        core: stub.core,
        blockedHosts: { load: async () => void order.push('hosts-load'), refresh: async () => void order.push('hosts-refresh') },
        firewall: { install: async () => (order.push('firewall'), []) },
        jobs: null,
        socketPath: path.join(dir, 'run', 'wsd.sock'),
        log: () => undefined,
        until,
      });
      for (let i = 0; i < 100 && !order.includes('loop'); i++) await new Promise((r) => setTimeout(r, 10));
      // the lookup answered in time: the first install has it (no extra round)
      expect(order).toEqual(['hosts-load', 'hosts-refresh', 'firewall', 'sweep', 'loop']);
      stop();
      await serving;
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('a resolver that hangs at start does not hold wsd up (systemd waits for wsd.sock): the last-known set is installed, the socket listens, the answer is installed when it comes', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-wsd-serve-'));
    try {
      const stub = stubCore();
      const order: string[] = [];
      const logs: string[] = [];
      stub.core.sweepJobs = async () => (order.push('sweep'), 0);
      stub.core.startFirewallLoop = () => (order.push('loop'), () => undefined);
      stub.core.firewallTick = async () => (order.push('tick'), []);
      let answer!: () => void;
      const lookup = new Promise<void>((r) => (answer = r));
      let stop!: () => void;
      const until = new Promise<void>((r) => (stop = r));
      const socketPath = path.join(dir, 'run', 'wsd.sock');
      const serving = serveWsd({
        core: stub.core,
        blockedHosts: { load: async () => void order.push('hosts-load'), refresh: () => (order.push('hosts-refresh'), lookup) },
        firewall: { install: async () => (order.push('firewall'), []) },
        jobs: null,
        socketPath,
        log: (l) => logs.push(l),
        until,
        startupLookupMs: 30,
      });
      for (let i = 0; i < 200 && !order.includes('loop'); i++) await new Promise((r) => setTimeout(r, 10));
      expect(order).toEqual(['hosts-load', 'hosts-refresh', 'firewall', 'sweep', 'loop']);
      expect((await fsp.lstat(socketPath)).isSocket()).toBe(true);
      expect(logs.join('\n')).toMatch(/still being looked up after 30 ms; wsd starts with the last-known addresses/);
      // the answer comes: one firewall round installs it
      answer();
      for (let i = 0; i < 100 && !order.includes('tick'); i++) await new Promise((r) => setTimeout(r, 10));
      expect(order.at(-1)).toBe('tick');
      stop();
      await serving;
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it("an answer that comes while the start's own install still runs waits for it: never two installs of the same chains at once", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-wsd-serve-'));
    try {
      const stub = stubCore();
      const order: string[] = [];
      stub.core.sweepJobs = async () => (order.push('sweep'), 0);
      stub.core.startFirewallLoop = () => (order.push('loop'), () => undefined);
      stub.core.firewallTick = async () => (order.push('tick'), []);
      let answer!: () => void;
      const lookup = new Promise<void>((r) => (answer = r));
      let installed!: () => void;
      const installing = new Promise<void>((r) => (installed = r));
      let stop!: () => void;
      const until = new Promise<void>((r) => (stop = r));
      const serving = serveWsd({
        core: stub.core,
        blockedHosts: { load: async () => undefined, refresh: () => lookup },
        // the start's install runs outside core's firewall lock (a slow one: a fresh boot rebuilds every chain)
        firewall: {
          install: async () => {
            order.push('install-begin');
            await installing;
            order.push('install-end');
            return [];
          },
        },
        jobs: null,
        socketPath: path.join(dir, 'wsd.sock'),
        log: () => undefined,
        until,
        startupLookupMs: 30,
      });
      for (let i = 0; i < 200 && !order.includes('install-begin'); i++) await new Promise((r) => setTimeout(r, 10));
      answer();
      await new Promise((r) => setTimeout(r, 50));
      expect(order).toEqual(['install-begin']);
      installed();
      for (let i = 0; i < 200 && !(order.includes('tick') && order.includes('loop')); i++) await new Promise((r) => setTimeout(r, 10));
      expect(order.indexOf('tick')).toBeGreaterThan(order.indexOf('install-end'));
      stop();
      await serving;
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('mount folders that cannot be prepared at start are logged loudly; wsd still serves (a start then fails the same way)', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-wsd-serve-'));
    try {
      const stub = stubCore();
      let stop!: () => void;
      const until = new Promise<void>((r) => (stop = r));
      const logs: string[] = [];
      const socketPath = path.join(dir, 'wsd.sock');
      const serving = serveWsd({
        core: stub.core,
        volumes: {
          prepare: async () => {
            throw new Error('/srv/halugraph/mnt is a symbolic link');
          },
        },
        firewall: { install: async () => [] },
        jobs: null,
        socketPath,
        log: (l) => logs.push(l),
        until,
      });
      await vi.waitFor(async () => expect(await createWsdClient(socketPath).ping()).toEqual({ version: '0.7.0' }), { timeout: 10_000, interval: 20 });
      expect(logs.join('\n')).toMatch(/mount folders .*symbolic link/);
      stop();
      await serving;
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('a firewall install that throws at start (getifaddrs: ENOMEM) is a missing firewall: one tick, then the sockets', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-wsd-serve-'));
    try {
      const stub = stubCore();
      const ticks: number[] = [];
      stub.core.firewallTick = async () => (ticks.push(1), ['x']);
      let stop!: () => void;
      const until = new Promise<void>((r) => (stop = r));
      const logs: string[] = [];
      const socketPath = path.join(dir, 'wsd.sock');
      const serving = serveWsd({
        core: stub.core,
        firewall: {
          install: async () => {
            throw new Error('getifaddrs: ENOMEM');
          },
        },
        jobs: null,
        socketPath,
        log: (l) => logs.push(l),
        until,
      });
      await vi.waitFor(async () => expect(await createWsdClient(socketPath).ping()).toEqual({ version: '0.7.0' }), { timeout: 10_000, interval: 20 });
      expect(ticks).toEqual([1]);
      expect(logs.join('\n')).toMatch(/cloud-firewall-missing at start: .*ENOMEM/);
      stop();
      await serving;
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('a firewall missing at start runs one tick (stop everything, refuse) before the sockets open', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-wsd-serve-'));
    try {
      const stub = stubCore();
      const ticks: number[] = [];
      stub.core.firewallTick = async () => (ticks.push(1), ['x']);
      let stop!: () => void;
      const until = new Promise<void>((r) => (stop = r));
      const serving = serveWsd({ core: stub.core, firewall: { install: async () => ['iptables -N HLG-IN'] }, jobs: null, socketPath: path.join(dir, 'wsd.sock'), log: () => undefined, until });
      for (let i = 0; i < 100 && ticks.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      expect(ticks).toEqual([1]);
      stop();
      await serving;
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('wsd entry point', () => {
  it('logs an unhandled rejection instead of taking the root daemon down', () => {
    const handlers = new Map<string, (e: unknown) => void>();
    const proc = { on: (ev: string, h: (e: unknown) => void) => void handlers.set(ev, h) };
    const lines: string[] = [];
    installCrashGuards((l) => lines.push(l), proc);
    expect([...handlers.keys()]).toEqual(['unhandledRejection']);
    handlers.get('unhandledRejection')!(new Error('wait for abc: Docker answered 500'));
    expect(lines.join('\n')).toMatch(/unhandled rejection: .*Docker answered 500/);
  });

  it('an uncaught exception stops wsd the SIGTERM way (its maintenance first), exit 1; SIGTERM / SIGINT exit 0, a second one is no kill', () => {
    const handlers = new Map<string, ((e?: unknown) => void)[]>();
    const proc = { on: (ev: string, h: (e?: unknown) => void) => void handlers.set(ev, [...(handlers.get(ev) ?? []), h]) };
    const emit = (ev: string, e?: unknown) => (handlers.get(ev) ?? []).forEach((h) => h(e));
    const lines: string[] = [];
    const sd = stopSignals((l) => lines.push(l), proc);
    expect([...handlers.keys()].sort()).toEqual(['SIGINT', 'SIGTERM', 'uncaughtException', 'unhandledRejection']);
    let ended = false;
    void sd.until.then(() => (ended = true));
    emit('uncaughtException', new Error('boom in a timer'));
    expect(lines.join('\n')).toMatch(/uncaught exception: .*boom in a timer/);
    expect(sd.exitCode()).toBe(1);
    emit('SIGTERM');
    expect(sd.exitCode()).toBe(1);
    expect(lines.join('\n')).toMatch(/already stopping/);
    return sd.until.then(() => {
      expect(ended).toBe(true);
      const other = stopSignals(() => undefined, { on: (ev: string, h: (e?: unknown) => void) => void (ev === 'SIGTERM' && h()) });
      expect(other.exitCode()).toBe(0);
      return other.until;
    });
  });

  describe('the GitHub App key of its jobs (spec §13.3 Password sign-in: wsd ignores a loaded github-app-key)', () => {
    let dir: string;
    beforeEach(async () => {
      dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg wsd creds ü-'));
    });
    afterEach(async () => {
      await fsp.rm(dir, { recursive: true, force: true });
    });
    const PEM = '-----BEGIN PRIVATE KEY-----\nMIIfake\n-----END PRIVATE KEY-----\n';

    it('auth: github with the credential → its PEM (jobs run); without it → none, said once', async () => {
      await fsp.writeFile(path.join(dir, 'github-app-key'), PEM);
      const lines: string[] = [];
      expect(await githubAppKey({ auth: 'github' }, dir, (l) => lines.push(l))).toBe(PEM);
      expect(lines).toEqual([]);
      const none: string[] = [];
      expect(await githubAppKey({ auth: 'github' }, path.join(dir, 'nothing here'), (l) => none.push(l))).toBeNull();
      expect(await githubAppKey({ auth: 'github' }, undefined, (l) => none.push(l))).toBeNull();
      expect(none).toHaveLength(2);
      for (const l of none) expect(l).toMatch(/no github-app-key credential: push, pull and import are unavailable/);
    });

    it('auth: password with a left-over github-app-key → ignored with one log line, never read (the inert github: block has no App: wsd must still start)', async () => {
      // a directory in the credential's place: reading it would throw (EISDIR), as createGithubApp would for app_id 0
      await fsp.mkdir(path.join(dir, 'github-app-key'));
      const lines: string[] = [];
      expect(await githubAppKey({ auth: 'password' }, dir, (l) => lines.push(l))).toBeNull();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/auth: password/);
      expect(lines[0]).toMatch(/github-app-key.*ignored/);
      expect(lines[0]).toMatch(/not-configured|Push runs in the workspace/);
      // a real key file is just as ignored
      await fsp.rm(path.join(dir, 'github-app-key'), { recursive: true });
      await fsp.writeFile(path.join(dir, 'github-app-key'), PEM);
      expect(await githubAppKey({ auth: 'password' }, dir, () => undefined)).toBeNull();
    });

    it('auth: password without the credential (the drop-in) → none, one quiet line (no "unavailable" warning)', async () => {
      const lines: string[] = [];
      expect(await githubAppKey({ auth: 'password' }, undefined, (l) => lines.push(l))).toBeNull();
      expect(await githubAppKey({ auth: 'password' }, dir, (l) => lines.push(l))).toBeNull();
      expect(lines).toHaveLength(2);
      for (const l of lines) {
        expect(l).toMatch(/auth: password/);
        expect(l).not.toMatch(/unavailable|ignored/);
      }
    });
  });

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
