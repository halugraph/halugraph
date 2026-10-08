/**
 * Gateway in process (spec §13.11; *(agent compiles)* spec §13.5): the disk gate of the agent's compile requests with a
 * real workspace (the process backend, the fake GitHub). The agent reaches its project server over the project's unix
 * socket — never through the gateway — so the gateway's disk rules come from the state it pushes to the supervisor
 * (`PUT /control/disk` → `disk.json`): a full volume (the usage fake) and the host low on disk (sparse images, the real
 * free space of the store under a raised `store.host_min_free_gb`) refuse `POST /api/compile/request` with the
 * gateway's own words, and back to ok it is queued. Nothing real: no Docker, no root, no network, no model.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { VolumeUsage, WsdApi } from '../contracts';
import type { WorkspaceManagerExt } from '../gateway/workspaces';
import { createProject, descendantProcesses, eventually, makeFakeBuilds, openProject, startCloudHarness, type CloudHarness, type HarnessSession } from '../testing/harness';

const skip = process.platform === 'win32';
const ALICE = { id: 3301, login: 'alice', name: 'Alice' };
const GIB = 1024 ** 3;
const FULL = { error: 'your workspace is full (49.5 of 50 GB)', hint: 'Delete old compiles (Compiles panel) or projects (dashboard), or empty the trash.' };
const HOST = { error: 'halugraph.com is low on disk space', hint: 'The administrator has been told. Saving still works; uploads, compiles and new projects wait until there is room.' };

interface SocketAnswer {
  status: number;
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

/** One request to the project server over its unix socket, as the CLI client sends it. */
function viaSocket(socketPath: string, method: string, p: string, body?: unknown, timeoutMs = 60_000): Promise<SocketAnswer> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        socketPath,
        method,
        path: p,
        headers: { 'x-halugraph-client': 'agent', ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}) },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: unknown = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = { text };
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error(`${method} ${p} over the socket timed out`)));
    req.on('error', reject);
    req.end(payload);
  });
}

describe.skipIf(skip)('the disk gate of the agent\'s compile requests — cloud mode is Linux-only (spec §13)', () => {
  let h: CloudHarness;
  let tmp: string;
  let workspaceTmp: string;
  let alice: HarnessSession;
  let root: string;
  let socketPath: string;
  const fakeUsage = new Map<number, VolumeUsage>();
  const saved = { home: process.env.HALUGRAPH_HOME, tmpdir: process.env.TMPDIR };
  const manager = () => h.gateway.deps.workspaces as WorkspaceManagerExt;

  /** The supervisor's private folder (`hlg-disk-XXXXXX`): its /tmp is this test's own (TMPDIR reaches the workspace). */
  const diskFolder = (): string | null => {
    const names = fs.readdirSync(workspaceTmp).filter((n) => /^hlg-disk-[A-Za-z0-9]{6}$/.test(n));
    return names.length === 1 ? path.join(workspaceTmp, names[0]) : null;
  };
  const diskState = (): Record<string, unknown> | null => {
    const folder = diskFolder();
    if (!folder) return null;
    try {
      return JSON.parse(fs.readFileSync(path.join(folder, 'disk.json'), 'utf8')) as Record<string, unknown>;
    } catch {
      return null;
    }
  };
  /** Wait until the pushed state matches `want` (after the gateway's next poll). */
  const pushed = (want: Record<string, unknown>) =>
    eventually(async () => {
      const s = diskState();
      return s && Object.entries(want).every(([k, v]) => s[k] === v) ? s : undefined;
    }, 30_000, 50);

  /** The artist types a message in the UI; the agent (on the socket) gets it: its turn. */
  async function turn(text: string): Promise<void> {
    const waiting = viaSocket(socketPath, 'POST', '/api/agent/wait', { timeout: 30 });
    // a message sent before the wait is registered is queued for it
    const sent = await alice.post('/alice/my-synth/api/agent/message', { text });
    expect(sent.status, sent.text).toBe(200);
    const got = await waiting;
    expect(got.status).toBe(200);
    expect(got.json).toMatchObject({ type: 'message', text });
  }
  const request = (reason: string) => viaSocket(socketPath, 'POST', '/api/compile/request', { reason });
  const queued = async () => ((await viaSocket(socketPath, 'GET', '/api/compiles')).json.compiles as { id: string; state: string; requestedBy?: string }[]).filter((c) => c.requestedBy === 'agent');

  beforeAll(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg agent compile disk ü-'));
    workspaceTmp = path.join(tmp, 'workspace-tmp');
    await fsp.mkdir(workspaceTmp);
    process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
    // the workspace's /tmp (the supervisor's private folder of disk.json) is this test's own: no leftover in /tmp
    process.env.TMPDIR = workspaceTmp;
    h = await startCloudHarness({
      users: [ALICE],
      ...(await makeFakeBuilds(tmp)),
      wrapWsd: (wsd: WsdApi): WsdApi => ({ ...wsd, usage: async (user) => fakeUsage.get(user) ?? wsd.usage(user), close: () => wsd.close() }),
    });
    // sparse images: the host's low-disk rule applies (spec §13.5); its minimum (the harness's 0) until a test raises it
    h.gateway.deps.config.store.preallocate = false;
    alice = await h.signIn('alice');
    await createProject(alice, 'my-synth', { name: 'My synth' });
    await openProject(alice, 'my-synth');
    root = fs.realpathSync(path.join(h.dataDir, 'homes', String(ALICE.id), 'projects', 'my-synth'));
    const instance = JSON.parse(fs.readFileSync(path.join(root, 'util', 'instance.json'), 'utf8')) as { socket?: string };
    socketPath = path.resolve(root, instance.socket ?? path.join('util', 'halugraph.sock'));
    const hello = await viaSocket(socketPath, 'POST', '/api/agent/hello', { name: 'disk-test-agent' });
    expect(hello.status).toBe(200);
  }, 180_000);

  afterAll(async () => {
    await h?.close();
    if (saved.home === undefined) delete process.env.HALUGRAPH_HOME;
    else process.env.HALUGRAPH_HOME = saved.home;
    if (saved.tmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved.tmpdir;
    // the supervisor removed its folder when it closed
    if (workspaceTmp) expect(fs.readdirSync(workspaceTmp).filter((n) => n.startsWith('hlg-disk-'))).toEqual([]);
    await fsp.rm(tmp, { recursive: true, force: true });
    expect(descendantProcesses().filter((p) => /halugraph-cloud|halugraph\.js|http-backend/.test(p.args))).toEqual([]);
  }, 60_000);

  it('the gateway\'s view of the disk reaches the workspace right after its start: disk.json, 0600, in a private 0700 folder', async () => {
    const state = await pushed({ hostLow: false });
    expect(Object.keys(state).sort()).toEqual(['hostLow', 'level', 'measuredAt', 'quotaBytes', 'usedBytes']);
    const folder = diskFolder()!;
    expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(folder, 'disk.json')).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(folder)).toEqual(['disk.json']);
  });

  it('a full volume: after the next poll the agent\'s compile request is refused with the gateway\'s words (507), nothing queued', async () => {
    fakeUsage.set(ALICE.id, { bytesUsed: 49.5 * GIB, bytesTotal: 50 * GIB, inodesUsed: 0, inodesTotal: 0 });
    await manager().tick();
    expect(manager().usage(ALICE.id)?.level).toBe('full');
    await pushed({ level: 'full', hostLow: false });
    await turn('make the title pink and compile');
    const before = (await queued()).length;
    const r = await request('the title is pink now');
    expect(r.status, JSON.stringify(r.json)).toBe(507);
    expect(r.json).toMatchObject(FULL);
    expect(await queued()).toHaveLength(before);
    // the gateway's own gate of the UI's compile says the same, word for word
    const ui = await alice.post('/alice/my-synth/api/compile', {});
    expect(ui.status).toBe(507);
    expect(ui.json()).toMatchObject(FULL);
  }, 120_000);

  it('the host low on disk: refused with the host text, also while the volume is fine', async () => {
    fakeUsage.set(ALICE.id, { bytesUsed: 1 * GIB, bytesTotal: 50 * GIB, inodesUsed: 0, inodesTotal: 0 });
    // the store's real free space under a minimum no disk has
    h.gateway.deps.config.store.hostMinFreeGb = 1_000_000_000;
    await manager().tick();
    expect(manager().hostLowOnDisk()).toBe(true);
    await pushed({ level: 'ok', hostLow: true });
    await turn('make the title pink and compile');
    const r = await request('the title is pink now');
    expect(r.status, JSON.stringify(r.json)).toBe(507);
    expect(r.json).toMatchObject(HOST);
    const ui = await alice.post('/alice/my-synth/api/compile', {});
    expect(ui.status).toBe(507);
    expect(ui.json()).toMatchObject(HOST);
  }, 120_000);

  it('back to ok: the agent\'s compile request is queued (requestedBy agent)', async () => {
    h.gateway.deps.config.store.hostMinFreeGb = 0;
    fakeUsage.set(ALICE.id, { bytesUsed: 1 * GIB, bytesTotal: 50 * GIB, inodesUsed: 0, inodesTotal: 0 });
    await manager().tick();
    expect(manager().hostLowOnDisk()).toBe(false);
    await pushed({ level: 'ok', hostLow: false });
    await turn('make the title pink and compile');
    const r = await request('the title is pink now');
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.compile).toMatchObject({ requestedBy: 'agent' });
    expect((await queued()).map((c) => c.id)).toContain(r.json.compile.id);
    // tidy: the compile is withdrawn (the harness closes the workspace anyway)
    expect((await alice.post('/alice/my-synth/api/compile/cancel', { id: r.json.compile.id })).status).toBe(200);
  }, 120_000);
});
