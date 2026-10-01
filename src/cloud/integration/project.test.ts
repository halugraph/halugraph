/**
 * Gateway in process (spec §13.11): a project behind the gateway — creation, the UI page (starting page, then the
 * gateway's own UI build with the terminal token and the storage scope), the proxied API in hosted mode, routes
 * the gateway never forwards, the terminal token through the gateway, a 2 MiB terminal paste byte-exact, a 50 MB
 * upload streamed with bounded memory, an aborted upload that aborts upstream, and the quota 507.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { makeRng } from '../../shared/testHelpers';
import type { VolumeUsage, WsdApi } from '../contracts';
import type { CloudHarness, HarnessSession } from '../testing/harness';
import { createProject, descendantProcesses, loopbackLookup, eventually, makeFakeBuilds, openProject, startCloudHarness } from '../testing/harness';
import type { WorkspaceManagerExt } from '../gateway/workspaces';

const skip = process.platform === 'win32';
const ALICE = { id: 3001, login: 'alice', name: 'Alice' };
const MIB = 1024 * 1024;

describe.skipIf(skip)('a project behind the gateway — cloud mode is Linux-only (spec §13)', () => {
  let h: CloudHarness;
  let tmp: string;
  let alice: HarnessSession;
  let terminalToken: string;
  const fakeUsage = new Map<number, VolumeUsage>();
  const savedHome = process.env.HALUGRAPH_HOME;

  beforeAll(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg project ü-'));
    process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
    h = await startCloudHarness({
      users: [ALICE],
      ...(await makeFakeBuilds(tmp)),
      wrapWsd: (wsd: WsdApi): WsdApi => ({ ...wsd, usage: async (user) => fakeUsage.get(user) ?? wsd.usage(user), close: () => wsd.close() }),
    });
    alice = await h.signIn('alice');
  }, 60_000);

  afterAll(async () => {
    await h?.close();
    if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
    else process.env.HALUGRAPH_HOME = savedHome;
    await fsp.rm(tmp, { recursive: true, force: true });
    expect(descendantProcesses().filter((p) => /halugraph-cloud|halugraph\.js|http-backend/.test(p.args))).toEqual([]);
  }, 60_000);

  it('creates a project and serves its UI page from the gateway: the starting page first, then the UI with its metas', async () => {
    const project = await createProject(alice, 'my-synth', { name: 'My synth' });
    expect(project).toMatchObject({ slug: 'my-synth', url: `${h.url}/alice/my-synth/` });
    await (h.gateway.deps.workspaces as WorkspaceManagerExt).stopProject(ALICE.id, 'my-synth');
    const first = await alice.request({ path: '/alice/my-synth/', headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } });
    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toBe('no-store');
    const opened = await openProject(alice, 'my-synth');
    terminalToken = opened.terminalToken;
    expect(opened.storageScope).toBe(`${ALICE.id}.${project.id}`);
    expect(opened.page.text).toContain(`/_/ui/`);
    expect(opened.page.headers['content-security-policy']).toContain("default-src 'none'");
    expect(opened.page.headers['x-frame-options']).toBe('SAMEORIGIN');
    // the slug without the slash redirects
    const bare = await alice.request({ path: '/alice/my-synth', headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } });
    expect(bare.status).toBe(301);
    expect(bare.headers.location).toBe('/alice/my-synth/');
  }, 240_000);

  it('proxies the project API in hosted mode, and never forwards api/shutdown or mcp', async () => {
    const info = await alice.get('/alice/my-synth/api/project');
    expect(info.status).toBe(200);
    const body = info.json();
    expect(body.hosted).toMatchObject({ publicUrl: `${h.url}/alice/my-synth/`, basePath: '/alice/my-synth', login: 'alice', project: 'my-synth', dashboardUrl: `${h.url}/alice/` });
    expect(body.previewBaseUrl).toMatch(new RegExp(`^http://[a-z2-7]{16}\\.hlgpv\\.localhost:${h.port}/preview/$`));
    expect(info.headers['set-cookie']).toBeUndefined();
    expect(info.headers['x-content-type-options']).toBe('nosniff');
    expect((await alice.post('/alice/my-synth/api/shutdown', {})).status).toBe(404);
    expect((await alice.get('/alice/my-synth/mcp')).status).toBe(404);
    // a script-type request to a proxied path is refused
    expect((await alice.get('/alice/my-synth/api/project', { 'sec-fetch-dest': 'script' })).status).toBe(403);
  }, 60_000);

  it('passes the terminal token through and carries a 2 MiB paste byte-exact', async () => {
    const noToken = await alice.post('/alice/my-synth/api/terminals', { cols: 120, rows: 40 });
    expect(noToken.status).toBe(403);
    const created = await alice.post('/alice/my-synth/api/terminals', { cols: 120, rows: 40 }, { 'x-halugraph-terminal-token': terminalToken });
    expect(created.status).toBe(200);
    const id = created.json().terminal.id as string;
    const ws = new WebSocket(`ws://${h.host}/alice/my-synth/ws/terminal/${encodeURIComponent(id)}?token=${terminalToken}`, {
      headers: { origin: h.url, cookie: alice.cookie },
      lookup: loopbackLookup,
    });
    let output = '';
    ws.on('message', (data: Buffer) => {
      output += data.toString('utf8');
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    try {
      const rng = makeRng(20261001);
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
      const size = 2 * MIB;
      const paste = Buffer.alloc(size);
      for (let i = 0; i < size; i++) paste[i] = i % 77 === 76 ? 10 : alphabet.charCodeAt(rng.int(alphabet.length));
      const sha = createHash('sha256').update(paste).digest('hex');
      ws.send(Buffer.from(`stty -echo -icanon -icrnl -ixon -isig -iexten; echo READY-$((40+2)); head -c ${size} > paste.bin; sha256sum paste.bin\r`));
      await eventually(async () => (output.includes('READY-42') ? true : undefined), 30_000, 50);
      for (let off = 0; off < size; off += 256 * 1024) ws.send(paste.subarray(off, off + 256 * 1024));
      await eventually(async () => (output.includes(`${sha}  paste.bin`) ? true : undefined), 60_000, 100);
    } finally {
      ws.close();
    }
  }, 120_000);

  it('streams a 50 MB upload with bounded memory', async () => {
    const size = 50_000_000;
    const chunk = Buffer.alloc(MIB, 7);
    const expected = createHash('sha256');
    for (let sent = 0; sent < size; sent += chunk.length) expected.update(chunk.subarray(0, Math.min(chunk.length, size - sent)));
    global.gc?.();
    const base = process.memoryUsage().arrayBuffers;
    let peak = base;
    const sampler = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().arrayBuffers);
    }, 20);
    try {
      const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: h.port,
            method: 'PUT',
            path: '/alice/my-synth/api/assets?name=big.bin',
            agent: false,
            headers: { host: h.host, origin: h.url, cookie: alice.cookie, 'content-type': 'application/octet-stream', 'content-length': String(size), 'sec-fetch-site': 'same-origin' },
          },
          (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (d) => (body += d));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
          },
        );
        req.on('error', reject);
        let sent = 0;
        const pump = () => {
          while (sent < size) {
            const n = Math.min(chunk.length, size - sent);
            sent += n;
            if (!req.write(chunk.subarray(0, n))) return void req.once('drain', pump);
          }
          req.end();
        };
        pump();
      });
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.body)).toMatchObject({ size, sha256: expected.digest('hex') });
    } finally {
      clearInterval(sampler);
    }
    // a buffered proxy would hold the whole 50 MB at once
    expect(peak - base).toBeLessThan(24 * MIB);
  }, 120_000);

  it('aborts the upstream upload when the client goes away (nothing is kept)', async () => {
    const tmpDir = path.join(h.dataDir, 'homes', String(ALICE.id), 'projects', 'my-synth', 'agents', 'tmp');
    const list = async () => (fs.existsSync(tmpDir) ? (await fsp.readdir(tmpDir)).sort() : []);
    const filesBefore = await list();
    const before = (await alice.get('/alice/my-synth/api/assets')).json().assets.length;
    let sawPartial = false;
    await new Promise<void>((resolve) => {
      const req = http.request({
        host: '127.0.0.1',
        port: h.port,
        method: 'PUT',
        path: '/alice/my-synth/api/assets?name=aborted.bin',
        agent: false,
        headers: { host: h.host, origin: h.url, cookie: alice.cookie, 'content-type': 'application/octet-stream', 'content-length': String(20 * MIB), 'sec-fetch-site': 'same-origin' },
      });
      req.on('error', () => resolve());
      req.write(Buffer.alloc(4 * MIB, 1), () => {
        // the upload reached the project server (a partial file in agents/tmp) before the client goes away
        void eventually(async () => ((await list()).length > filesBefore.length ? true : undefined), 10_000, 20)
          .then(() => (sawPartial = true))
          .catch(() => undefined)
          .finally(() => {
            req.destroy();
            resolve();
          });
      });
    });
    expect(sawPartial).toBe(true);
    await eventually(async () => (JSON.stringify(await list()) === JSON.stringify(filesBefore) ? true : undefined), 20_000);
    expect((await alice.get('/alice/my-synth/api/assets')).json().assets.length).toBe(before);
  }, 60_000);

  it('answers 507 to uploads, compiles, new projects and pulls when the volume is full, never to saves', async () => {
    fakeUsage.set(ALICE.id, { bytesUsed: 49.5 * 1024 ** 3, bytesTotal: 50 * 1024 ** 3, inodesUsed: 0, inodesTotal: 0 });
    await (h.gateway.deps.workspaces as WorkspaceManagerExt).tick();
    expect(h.gateway.deps.workspaces.usage(ALICE.id)?.level).toBe('full');
    const upload = await alice.request({ method: 'PUT', path: '/alice/my-synth/api/assets?name=x.bin', headers: { origin: h.url, 'content-type': 'application/octet-stream', 'sec-fetch-site': 'same-origin' }, body: Buffer.from('x') });
    expect(upload.status).toBe(507);
    expect(upload.json()).toMatchObject({ error: 'your workspace is full (49.5 of 50 GB)' });
    expect((await alice.post('/alice/my-synth/api/compile', {})).status).toBe(507);
    expect((await alice.post('/_/api/projects', { slug: 'another' })).status).toBe(507);
    expect((await alice.post('/alice/my-synth/api/git/pull', {})).status).toBe(507);
    const save = await alice.post('/alice/my-synth/api/save', { message: 'still saves' });
    expect(save.status).not.toBe(507);
    const me = (await alice.get('/_/api/me')).json();
    expect(me.usage).toMatchObject({ level: 'full' });
    fakeUsage.delete(ALICE.id);
    fakeUsage.set(ALICE.id, { bytesUsed: 1, bytesTotal: 50 * 1024 ** 3, inodesUsed: 0, inodesTotal: 0 });
    await (h.gateway.deps.workspaces as WorkspaceManagerExt).tick();
    expect((await alice.post('/alice/my-synth/api/compile', {})).status).toBe(200);
  }, 60_000);
});
