/**
 * The asset routes (spec §12 "Server & API", §5.3): `PUT /api/assets?name=` (the one exception to the
 * JSON-only rule), `GET /api/assets`, `GET /api/assets/<file>` (headers, ranges, traversal), `POST
 * /api/assets/cleanup` — against a real initialized temp project, real git and a real HTTP server on port 0
 * (so the Host / Origin checks see real values).
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import type { AssetListResponse, AssetUploadResponse } from '../shared/api';
import type { GraphDoc, ProjectInfo, ServerState } from '../shared/types';
import { HALUGRAPH_VERSION } from '../shared/version';
import { servedType } from './assetRoutes';
import { AgentBridge } from './bridge';
import { CompileManager } from './compiles';
import { Git } from './git';
import { createApp, type AppContext } from './http';
import { initProject } from './init';
import { HeadTracker } from './state';
import { ProjectStore } from './store';

const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

let env: NodeJS.ProcessEnv;
beforeAll(async () => {
  const home = await tmp('hlg-assets-http-home-');
  const cfg = path.join(home, 'gitconfig');
  await fsp.writeFile(cfg, '');
  env = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: home, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE']) delete env[k];
});

interface Harness {
  root: string;
  /** Asset files the template seeded (the example graphs use them). */
  seeded: string[];
  store: ProjectStore;
  git: Git;
  bridge: AgentBridge;
  server: http.Server;
  port: number;
  api: ReturnType<typeof request>;
  close(): Promise<void>;
}
const harnesses: Harness[] = [];
afterAll(async () => {
  await Promise.all(harnesses.map((h) => h.close()));
  await Promise.all(tmpDirs.map((d) => fsp.rm(d, { recursive: true, force: true })));
});

async function setup(opts: { maxAttachmentBytes?: number } = {}): Promise<Harness> {
  const root = path.join(await tmp('hlg assets http ü-'), 'my project ✨');
  await initProject(root, { name: 'Assets ✨', git: { env } });
  const git = new Git(root, { env });
  const store = new ProjectStore(root);
  const compiles = new CompileManager(root, store, git);
  await compiles.load();
  const bridge = new AgentBridge({ root });
  const head = new HeadTracker(git);
  await head.refresh();
  let port = 0;
  const info = (): ProjectInfo => ({
    root,
    hlg: { halugraph: HALUGRAPH_VERSION, name: 'Assets ✨', description: '', main: 'main' },
    version: HALUGRAPH_VERSION,
    url: `http://127.0.0.1:${port}/`,
    previewBaseUrl: `http://127.0.0.1:${port + 1}/preview/`,
    socket: null,
    pid: process.pid,
  });
  const ctx: AppContext = { root, store, git, compiles, bridge, info, uiDir: null, onShutdown: () => undefined, head, security: { host: '127.0.0.1', port: () => port }, maxAttachmentBytes: opts.maxAttachmentBytes };
  const server = http.createServer(createApp(ctx));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as { port: number }).port;
  const h: Harness = {
    root,
    seeded: [],
    store,
    git,
    bridge,
    server,
    port,
    api: request(server),
    async close() {
      await compiles.close();
      bridge.dispose();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
  harnesses.push(h);
  h.seeded = allAssetsOnDisk(h);
  return h;
}

const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(40);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

function upload(h: Harness, name: string, body: Buffer | string, contentType: string | null = 'application/octet-stream') {
  const req = h.api.put(`/api/assets?name=${encodeURIComponent(name)}`);
  if (contentType !== null) req.set('content-type', contentType);
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
  // superagent would JSON-serialize a Buffer sent as application/json: send such (ASCII) bodies as text
  return req.send(/json/i.test(contentType ?? '') ? bytes.toString('latin1') : bytes);
}

/** Raw request (no client-side normalization of the path). */
function raw(h: Harness, method: string, pathname: string, opts: { headers?: http.OutgoingHttpHeaders; body?: Buffer | AsyncIterable<Buffer> } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: h.port, method, path: pathname, headers: opts.headers });
    req.on('response', (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(parts) }));
    });
    req.on('error', reject);
    const body = opts.body;
    if (body === undefined) req.end();
    else if (Buffer.isBuffer(body)) req.end(body);
    else
      void (async () => {
        try {
          for await (const chunk of body) {
            if (!req.write(chunk)) await new Promise((r) => req.once('drain', r));
          }
          req.end();
        } catch {
          req.destroy();
        }
      })();
  });
}

function allAssetsOnDisk(h: Pick<Harness, 'root'>): string[] {
  const dir = path.join(h.root, 'assets');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^[0-9a-f]{16}-/.test(f)).sort() : [];
}
/** Asset files on disk besides the seeded examples. */
function assetsOnDisk(h: Harness): string[] {
  return allAssetsOnDisk(h).filter((f) => !h.seeded.includes(f));
}
const notSeeded = (h: Harness) => (a: { file: string }) => !h.seeded.includes(path.posix.basename(a.file));

function rawGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' });
}

// ---------------------------------------------------------------------------
// PUT /api/assets
// ---------------------------------------------------------------------------

describe('PUT /api/assets', () => {
  it('stores the raw bytes content-addressed and answers the facts', async () => {
    const h = await setup();
    const data = png(320, 200);
    const res = await upload(h, 'Layout sketch.png', data);
    expect(res.status).toBe(200);
    const body = res.body as AssetUploadResponse;
    expect(body).toEqual({ file: `assets/${sha(data).slice(0, 16)}-Layout-sketch.png`, sha256: sha(data), size: data.length, mime: 'image/png', width: 320, height: 200, existed: false });
    expect(fs.readFileSync(path.join(h.root, body.file))).toEqual(data);
  });

  it('the same bytes again → the same file, existed: true', async () => {
    const h = await setup();
    const a = await upload(h, 'x.csv', 'a,b\n', 'text/csv');
    const b = await upload(h, 'x.csv', 'a,b\n');
    expect(a.body.existed).toBe(false);
    expect(b.body).toEqual({ ...a.body, existed: true });
    expect(assetsOnDisk(h)).toHaveLength(1);
  });

  it("accepts the file's own (non-safelisted) type — also application/json, which is NOT parsed as a request body", async () => {
    const h = await setup();
    for (const [name, type, body] of [
      ['p.png', 'image/png', png(1, 1)],
      ['d.csv', 'text/csv; charset=utf-8', Buffer.from('a,b\n')],
      ['c.json', 'application/json', Buffer.from('{"not": "a request"')], // invalid JSON on purpose
      ['v.webm', 'audio/webm;codecs=opus', Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80])],
      ['m.glb', 'model/gltf-binary', Buffer.from([1, 2, 3])],
    ] as const) {
      const res = await upload(h, name, body, type);
      expect(res.status, `${name}: ${JSON.stringify(res.body)}`).toBe(200);
    }
    const json = await upload(h, 'big.json', Buffer.alloc(11 * 1024 * 1024, 0x20), 'application/json'); // > the 10 MB JSON limit
    expect(json.status).toBe(200);
    expect(json.body.size).toBe(11 * 1024 * 1024);
  });

  it.each([
    ['text/plain', 'text/plain'],
    ['text/plain with charset', 'Text/Plain; charset=utf-8'],
    ['multipart/form-data', 'multipart/form-data; boundary=----x'],
    ['urlencoded', 'application/x-www-form-urlencoded'],
    ['missing', null],
    ['malformed', 'garbage'],
    ['wildcard', '*/*'],
  ])('content type %s → 415 with a hint, nothing stored', async (_label, type) => {
    const h = await setup();
    const res = await upload(h, 'x.png', png(1, 1), type);
    expect(res.status).toBe(415);
    expect(res.body.error).toMatch(/content type|Content-Type/i);
    expect(res.body.hint).toMatch(/application\/octet-stream/);
    expect(assetsOnDisk(h)).toEqual([]);
  });

  it('only PUT /api/assets is exempt from the JSON rule (other routes and methods: 415)', async () => {
    const h = await setup();
    expect((await h.api.post('/api/assets?name=x.png').set('content-type', 'application/octet-stream').send(png(1, 1))).status).toBe(415);
    expect((await h.api.put('/api/graph?name=main').set('content-type', 'application/octet-stream').send(Buffer.from('x'))).status).toBe(415);
    expect((await h.api.put('/api/assets/x?name=x.png').set('content-type', 'application/octet-stream').send(Buffer.from('x'))).status).toBe(415);
    expect((await h.api.post('/api/assets/cleanup').set('content-type', 'application/octet-stream').send(Buffer.from('{}'))).status).toBe(415);
  });

  it('missing / repeated / blank name → 400 (nothing stored)', async () => {
    const h = await setup();
    for (const url of ['/api/assets', '/api/assets?name=', '/api/assets?name=%20%20', '/api/assets?name=a&name=b']) {
      const res = await h.api.put(url).set('content-type', 'application/octet-stream').send(Buffer.from('x'));
      expect(res.status, url).toBe(400);
      expect(res.body.hint, url).toBeTruthy();
    }
    expect(assetsOnDisk(h)).toEqual([]);
  });

  it('over the limit by Content-Length → 413 before reading; by streaming (chunked) → 413; nothing stored', async () => {
    const h = await setup({ maxAttachmentBytes: 1000 });
    const big = await raw(h, 'PUT', '/api/assets?name=big.bin', { headers: { 'content-type': 'application/octet-stream', 'content-length': '5000000' }, body: Buffer.alloc(5_000_000, 1) });
    expect(big.status).toBe(413);
    const json = JSON.parse(big.body.toString());
    expect(json.error).toMatch(/limit/);
    expect(json.hint).toMatch(/--max-attachment-mb/);
    async function* stream(): AsyncGenerator<Buffer> {
      for (let i = 0; i < 50; i++) yield Buffer.alloc(100, i);
    }
    const chunked = await raw(h, 'PUT', '/api/assets?name=big2.bin', { headers: { 'content-type': 'application/octet-stream' }, body: stream() });
    expect(chunked.status).toBe(413);
    expect(assetsOnDisk(h)).toEqual([]);
    expect(fs.readdirSync(path.join(h.root, 'agents/tmp')).filter((f) => f.startsWith('.hlg-upload'))).toEqual([]);
    // the server keeps working
    const ok = await upload(h, 'ok.bin', Buffer.alloc(1000, 2));
    expect(ok.status).toBe(200);
  });

  it('a 413 one byte over the limit names numbers that differ (not "1.0 MB is larger than 1 MB")', async () => {
    const h = await setup({ maxAttachmentBytes: 1024 * 1024 });
    const res = await raw(h, 'PUT', '/api/assets?name=big.bin', { headers: { 'content-type': 'application/octet-stream' }, body: Buffer.alloc(1024 * 1024 + 1, 1) });
    expect(res.status).toBe(413);
    const { error } = JSON.parse(res.body.toString()) as { error: string };
    expect(error).toContain('1048577 bytes');
    expect(error).toContain('1048576 bytes');
  });

  it('a refused upload is answered only once its body was read to the end (closing with unread data resets the connection — reliably on Windows)', async () => {
    const h = await setup({ maxAttachmentBytes: 1000 });
    const sock = net.connect(h.port, '127.0.0.1');
    await new Promise<void>((resolve) => sock.once('connect', () => resolve()));
    let received = '';
    sock.on('data', (c: Buffer) => (received += c.toString('latin1')));
    const closed = new Promise<void>((resolve) => sock.once('close', () => resolve()));
    const body = Buffer.alloc(200_000, 1);
    sock.write(`PUT /api/assets?name=big.bin HTTP/1.1\r\nHost: 127.0.0.1:${h.port}\r\nContent-Type: application/octet-stream\r\nContent-Length: ${body.length}\r\n\r\n`);
    sock.write(body.subarray(0, 50_000));
    await new Promise((r) => setTimeout(r, 300));
    expect(received).toBe(''); // (refused by Content-Length at once, but not answered while the body is still coming)
    sock.write(body.subarray(50_000)); // (no half-close: the server would take that as an aborted request)
    await closed; // the server answers, then closes (Connection: close)
    expect(received).toMatch(/^HTTP\/1\.1 413 /);
    expect(received).toMatch(/connection: close/i);
    expect(assetsOnDisk(h)).toEqual([]);
  });

  it('a large streamed upload over the limit gets its 413 and the client can finish sending (no hang, no reset)', async () => {
    const h = await setup({ maxAttachmentBytes: 64 * 1024 });
    let sent = 0;
    async function* big(): AsyncGenerator<Buffer> {
      for (let i = 0; i < 400; i++) {
        sent += 64 * 1024;
        yield Buffer.alloc(64 * 1024, i % 256); // 25 MB in total
      }
    }
    const res = await raw(h, 'PUT', '/api/assets?name=huge.bin', { headers: { 'content-type': 'application/octet-stream' }, body: big() });
    expect(res.status).toBe(413);
    expect(res.headers.connection).toBe('close');
    expect(assetsOnDisk(h)).toEqual([]);
    expect(sent).toBeGreaterThan(64 * 1024);
  });

  it('the 10 MB JSON limit still applies to JSON routes', async () => {
    const h = await setup();
    const res = await h.api.put('/api/graph?name=huge').set('content-type', 'application/json').send(JSON.stringify({ text: 'x'.repeat(11 * 1024 * 1024) }));
    expect(res.status).toBe(413);
  });

  it('Origin / Host / Fetch Metadata checks apply', async () => {
    const h = await setup();
    const put = (headers: Record<string, string>) => raw(h, 'PUT', '/api/assets?name=x.png', { headers: { 'content-type': 'application/octet-stream', ...headers }, body: png(1, 1) });
    expect((await put({ origin: 'http://evil.example' })).status).toBe(403);
    expect((await put({ origin: `http://127.0.0.1:${h.port + 1}` })).status).toBe(403); // the preview origin
    expect((await put({ origin: 'null' })).status).toBe(403);
    expect((await put({ host: 'evil.example' })).status).toBe(403);
    expect((await put({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' })).status).toBe(403);
    expect(assetsOnDisk(h)).toEqual([]);
    expect((await put({ origin: `http://127.0.0.1:${h.port}`, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' })).status).toBe(200);
  });

  it('the upload shows up in GET /api/state and GET /api/all', async () => {
    const h = await setup();
    const res = await upload(h, 'a.png', png(2, 2));
    const state = (await h.api.get('/api/state')).body as ServerState;
    expect(state.assets?.filter(notSeeded(h)).map((a) => a.file)).toEqual([res.body.file]);
    const all = (await h.api.get('/api/all')).body;
    expect(all.assets.filter(notSeeded(h)).map((a: { file: string }) => a.file)).toEqual([res.body.file]);
  });

  it('concurrent uploads of the same bytes → one file', async () => {
    const h = await setup();
    const data = Buffer.alloc(300_000, 7);
    const results = await Promise.all(Array.from({ length: 5 }, () => upload(h, 'same.bin', data)));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(results.filter((r) => !r.body.existed)).toHaveLength(1);
    expect(assetsOnDisk(h)).toHaveLength(1);
  });

  it('a client that disconnects mid-upload leaves nothing behind', async () => {
    const h = await setup();
    const req = http.request({ host: '127.0.0.1', port: h.port, method: 'PUT', path: '/api/assets?name=cut.bin', headers: { 'content-type': 'application/octet-stream', 'content-length': '100000' } });
    req.on('error', () => undefined);
    req.write(Buffer.alloc(1000, 1));
    // barriers, no wall-clock windows: the upload has started (its temp file exists), then it is gone
    const tmpFiles = () => (fs.existsSync(path.join(h.root, 'agents/tmp')) ? fs.readdirSync(path.join(h.root, 'agents/tmp')).filter((f) => f.startsWith('.hlg-upload')) : []);
    while (!tmpFiles().length) await new Promise((r) => setTimeout(r, 5));
    req.destroy();
    while (tmpFiles().length) await new Promise((r) => setTimeout(r, 5));
    expect(fs.readdirSync(path.join(h.root, 'agents/tmp')).filter((f) => f.startsWith('.hlg-upload'))).toEqual([]);
    expect(assetsOnDisk(h)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// GET /api/assets, GET /api/assets/<file>
// ---------------------------------------------------------------------------

describe('GET /api/assets', () => {
  it('lists every asset with referencedBy from the saved graphs', async () => {
    const h = await setup();
    const used = (await upload(h, 'used.png', png(4, 4))).body as AssetUploadResponse;
    const unused = (await upload(h, 'unused.csv', 'a\n')).body as AssetUploadResponse;
    const main = (await h.api.get('/api/graph?name=main')).body.graph as GraphDoc;
    const withRef: GraphDoc = { ...main, nodes: main.nodes.map((n, i) => (i === 0 ? { ...n, attachments: [{ file: used.file, name: 'layout', role: 'reference' }] } : n)) };
    expect((await h.api.put('/api/graph?name=main').set('content-type', 'application/json').send({ graph: withRef })).status).toBe(200);
    const list = (await h.api.get('/api/assets').set('x-halugraph-client', 'agent')).body as AssetListResponse;
    expect(list.assets.filter(notSeeded(h)).map((a) => a.file)).toEqual([used.file, unused.file].sort());
    expect(list.assets.find((a) => a.file === used.file)).toMatchObject({ mime: 'image/png', width: 4, height: 4, referencedBy: [{ graph: 'main', node: withRef.nodes[0].id, name: 'layout' }] });
    expect(list.assets.find((a) => a.file === unused.file)?.referencedBy).toEqual([]);
  });

  it('a fresh project lists the seeded example assets, referenced by the example graph', async () => {
    const h = await setup();
    const list = (await h.api.get('/api/assets')).body as AssetListResponse;
    expect(list.assets.map((a) => path.posix.basename(a.file))).toEqual(h.seeded);
    for (const a of list.assets) {
      expect(a.sha256.slice(0, 16), a.file).toBe(path.posix.basename(a.file).slice(0, 16));
      expect(a.referencedBy.length, a.file).toBeGreaterThan(0);
    }
  });

  it('a project without assets/ → []', async () => {
    const h = await setup();
    fs.rmSync(path.join(h.root, 'assets'), { recursive: true });
    expect((await h.api.get('/api/assets')).body).toEqual({ assets: [] });
  });
});

describe('GET /api/assets/<file>', () => {
  it('serves the bytes with the sniffed type, nosniff, ETag = sha256, immutable caching, a download name', async () => {
    const h = await setup();
    const data = png(8, 8);
    const up = (await upload(h, 'my pic.png', data, 'application/octet-stream')).body as AssetUploadResponse;
    const res = await raw(h, 'GET', `/api/${up.file}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(data);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers.etag).toBe(`"${up.sha256}"`);
    expect(res.headers['cache-control']).toMatch(/immutable/);
    expect(res.headers['content-disposition']).toBe(`inline; filename="my-pic.png"; filename*=UTF-8''my-pic.png`);
    expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(res.headers['content-security-policy']).toBe("frame-ancestors 'self'");
    // the agent may read it too
    expect((await raw(h, 'GET', `/api/${up.file}`, { headers: { 'x-halugraph-client': 'agent' } })).status).toBe(200);
  });

  it('SVG, HTML, XML, PDF and text are served with a CSP sandbox', async () => {
    const h = await setup();
    const cases: [string, string, string][] = [
      ['x.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'image/svg+xml'],
      ['x.html', '<!doctype html><script>alert(1)</script>', 'text/html; charset=utf-8'],
      ['x.png', '<html><script>alert(1)</script></html>', 'text/html; charset=utf-8'], // HTML pretending to be a PNG
      ['x.xml', '<?xml version="1.0"?><note/>', 'application/xml'],
      ['x.pdf', '%PDF-1.4\n', 'application/pdf'],
      ['x.txt', 'hi', 'text/plain; charset=utf-8'],
      ['x.bin', '\u0001\u0002', 'application/octet-stream'],
    ];
    for (const [name, content, type] of cases) {
      const up = (await upload(h, name, content)).body as AssetUploadResponse;
      const res = await raw(h, 'GET', `/api/${up.file}`);
      expect(res.headers['content-type'], name).toBe(type);
      expect(res.headers['content-security-policy'], name).toBe("sandbox; frame-ancestors 'self'");
      expect(res.headers['x-content-type-options'], name).toBe('nosniff');
    }
  });

  it('(M7) servedType never answers with a scripting type (a listing recorded before the rule)', () => {
    for (const t of ['text/javascript', 'application/javascript', 'application/wasm', 'text/jscript', 'application/x-ecmascript']) expect(servedType(t), t).toBe('application/octet-stream');
    expect(servedType('text/plain')).toBe('text/plain; charset=utf-8');
    expect(servedType('application/json')).toBe('application/json; charset=utf-8');
    expect(servedType('image/png')).toBe('image/png');
  });

  it('(M7) a declared scripting type is stored and served as application/octet-stream (sandboxed)', async () => {
    const h = await setup();
    for (const type of ['text/javascript', 'application/javascript', 'application/wasm', 'text/jscript', 'application/ecmascript']) {
      const up = await upload(h, `x ${type.replace('/', '-')}.js`, `alert(${JSON.stringify(type)})`, type);
      expect(up.status, type).toBe(200);
      expect((up.body as AssetUploadResponse).mime, type).toBe('application/octet-stream');
      const res = await raw(h, 'GET', `/api/${(up.body as AssetUploadResponse).file}`);
      expect(res.headers['content-type'], type).toBe('application/octet-stream');
      expect(res.headers['content-security-policy'], type).toBe("sandbox; frame-ancestors 'self'");
      expect(res.headers['x-content-type-options'], type).toBe('nosniff');
    }
  });

  it('Range requests (audio / video seeking), HEAD and conditional GETs', async () => {
    const h = await setup();
    const data = Buffer.from('RIFF\u0000\u0000\u0000\u0000WAVEfmt 0123456789abcdef', 'latin1');
    const up = (await upload(h, 'clip.wav', data)).body as AssetUploadResponse;
    const part = await raw(h, 'GET', `/api/${up.file}`, { headers: { range: 'bytes=4-11' } });
    expect(part.status).toBe(206);
    expect(part.headers['content-range']).toBe(`bytes 4-11/${data.length}`);
    expect(part.body).toEqual(data.subarray(4, 12));
    expect(part.headers['accept-ranges']).toBe('bytes');
    const bad = await raw(h, 'GET', `/api/${up.file}`, { headers: { range: 'bytes=9999-' } });
    expect(bad.status).toBe(416);
    const head = await raw(h, 'HEAD', `/api/${up.file}`);
    expect(head.status).toBe(200);
    expect(head.headers['content-length']).toBe(String(data.length));
    expect(head.body.length).toBe(0);
    const cached = await raw(h, 'GET', `/api/${up.file}`, { headers: { 'if-none-match': `"${up.sha256}"` } });
    expect(cached.status).toBe(304);
  });

  it('error answers (416, a file gone mid-request) are plain JSON errors — never the asset\'s type, ETag, immutable caching or download name', async () => {
    // review M3: the success headers were set before sending, so a 416 / 404 went out as e.g.
    // "audio/wav; charset=utf-8" with "Cache-Control: immutable, max-age=1 year" (a cacheable error)
    const h = await setup();
    const data = Buffer.from('RIFF\u0000\u0000\u0000\u0000WAVEfmt 0123456789abcdef', 'latin1');
    const up = (await upload(h, 'clip.wav', data)).body as AssetUploadResponse;
    const check = (res: { status: number; headers: http.IncomingHttpHeaders; body: Buffer }, status: number) => {
      expect(res.status).toBe(status);
      expect(res.headers['content-type']).toMatch(/^application\/json/);
      expect(JSON.parse(res.body.toString('utf8')).error).toEqual(expect.any(String));
      expect(res.headers.etag ?? '').not.toContain(up.sha256);
      for (const k of ['content-disposition', 'last-modified']) expect(res.headers[k], k).toBeUndefined();
      expect(res.headers['cache-control'] ?? '').not.toMatch(/immutable|max-age=[1-9]/);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
    };
    const bad = await raw(h, 'GET', `/api/${up.file}`, { headers: { range: 'bytes=9999-' } });
    check(bad, 416);
    expect(bad.headers['content-range']).toBe(`bytes */${data.length}`);
    const real = await h.store.assets.open(path.posix.basename(up.file));
    const spy = vi.spyOn(h.store.assets, 'open').mockResolvedValue({ abs: path.join(h.root, 'assets', 'vanished.bin'), info: real!.info });
    try {
      check(await raw(h, 'GET', `/api/${up.file}`), 404);
    } finally {
      spy.mockRestore();
    }
  });

  it('only files directly in assets/: traversal in every encoding, other files, symlinks → 404 (never the file)', async () => {
    const h = await setup();
    const up = (await upload(h, 'ok.txt', 'ok')).body as AssetUploadResponse;
    const name = path.basename(up.file);
    const secret = fs.readFileSync(path.join(h.root, '.hlg'), 'utf8');
    fs.writeFileSync(path.join(h.root, 'assets', 'README.md'), '# not an asset');
    fs.symlinkSync(path.join(h.root, '.hlg'), path.join(h.root, 'assets', `${'a'.repeat(16)}-link.txt`));
    fs.mkdirSync(path.join(h.root, 'assets', 'sub'));
    fs.writeFileSync(path.join(h.root, 'assets', 'sub', `${'b'.repeat(16)}-deep.txt`), secret);
    const bad = [
      '/api/assets/..%2f.hlg',
      '/api/assets/%2e%2e%2f.hlg',
      '/api/assets/%2E%2E%2F.hlg',
      '/api/assets/..%5c.hlg',
      '/api/assets/%2e%2e',
      '/api/assets/..',
      '/api/assets/.',
      '/api/assets/%252e%252e%252f.hlg',
      '/api/assets/../.hlg',
      '/api/assets/..;/.hlg',
      `/api/assets/${name}%00`,
      `/api/assets/${name}%2f`,
      `/api/assets/sub%2f${'b'.repeat(16)}-deep.txt`,
      `/api/assets/sub/${'b'.repeat(16)}-deep.txt`,
      `/api/assets/${'a'.repeat(16)}-link.txt`,
      '/api/assets/README.md',
      '/api/assets/%',
      '/api/assets/%E0%A4%A',
      `/api/assets/${name.toUpperCase()}`,
      `/api/assets/%2Fetc%2Fpasswd`,
      '/api/assets//etc/passwd',
    ];
    for (const p of bad) {
      const res = await raw(h, 'GET', p);
      expect([400, 404], `${p} → ${res.status}`).toContain(res.status);
      expect(res.body.toString(), p).not.toContain(secret.slice(0, 20));
    }
    expect((await raw(h, 'GET', `/api/assets/${encodeURIComponent(name)}`)).status).toBe(200);
  });

  it('a unicode file name works (percent-encoded)', async () => {
    const h = await setup();
    const up = (await upload(h, 'Klänge ✨ 音.wav', 'RIFF')).body as AssetUploadResponse;
    const res = await raw(h, 'GET', `/api/assets/${encodeURIComponent(path.basename(up.file))}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain("filename*=UTF-8''");
  });

  it('no-cors requests of other origins (e.g. <img> on the preview origin) are refused', async () => {
    const h = await setup();
    const up = (await upload(h, 'p.png', png(1, 1))).body as AssetUploadResponse;
    const res = await raw(h, 'GET', `/api/${up.file}`, { headers: { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' } });
    expect(res.status).toBe(403);
    const same = await raw(h, 'GET', `/api/${up.file}`, { headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' } });
    expect(same.status).toBe(200);
  });

  it('unknown asset → 404 JSON with a hint', async () => {
    const h = await setup();
    const res = await h.api.get('/api/assets/0123456789abcdef-nope.png');
    expect(res.status).toBe(404);
    expect(res.body.hint).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// POST /api/assets/cleanup
// ---------------------------------------------------------------------------

describe('POST /api/assets/cleanup', () => {
  it('deletes unreferenced files and commits the removal of tracked ones', async () => {
    const h = await setup();
    const a = (await upload(h, 'a.png', png(1, 2))).body as AssetUploadResponse;
    const b = (await upload(h, 'b.png', png(2, 1))).body as AssetUploadResponse;
    const main = (await h.api.get('/api/graph?name=main')).body.graph as GraphDoc;
    const withRef: GraphDoc = { ...main, nodes: main.nodes.map((n, i) => (i === 0 ? { ...n, attachments: [{ file: a.file, name: 'a', role: 'reference' }] } : n)) };
    const saved = await h.api.post('/api/save').set('content-type', 'application/json').send({ graphs: { main: withRef } });
    expect(saved.status).toBe(200);
    expect(rawGit(h.root, 'ls-files', 'assets').trim().split('\n').filter((f) => !h.seeded.includes(path.posix.basename(f)))).toEqual(['assets/README.md', a.file].filter((f) => fs.existsSync(path.join(h.root, f))).sort());
    // now drop the reference and clean up
    await h.api.post('/api/save').set('content-type', 'application/json').send({ graphs: { main } });
    const res = await h.api.post('/api/assets/cleanup').set('content-type', 'application/json').send({});
    expect(res.status).toBe(200);
    expect(res.body.removed.sort()).toEqual([a.file, b.file].sort());
    expect(res.body.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(assetsOnDisk(h)).toEqual([]);
    expect(rawGit(h.root, 'status', '--porcelain')).toBe('');
    const state = (await h.api.get('/api/state')).body as ServerState;
    expect(state.head).toBe(res.body.commit.slice(0, 7));
    expect(state.assets?.filter(notSeeded(h))).toEqual([]);
  });

  it('a referenced file → 409; bad bodies → 400; wrong content type → 415', async () => {
    const h = await setup();
    const a = (await upload(h, 'a.png', png(1, 2))).body as AssetUploadResponse;
    const main = (await h.api.get('/api/graph?name=main')).body.graph as GraphDoc;
    await h.api.put('/api/graph?name=main').set('content-type', 'application/json').send({ graph: { ...main, nodes: main.nodes.map((n, i) => (i === 0 ? { ...n, attachments: [{ file: a.file, name: 'a', role: 'embed' }] } : n)) } });
    const conflict = await h.api.post('/api/assets/cleanup').set('content-type', 'application/json').send({ files: [a.file] });
    expect(conflict.status).toBe(409);
    expect(conflict.body.hint).toContain('main');
    for (const body of [[], { files: 'x' }, { files: [1] }, { files: ['../.hlg'] }]) {
      const res = await h.api.post('/api/assets/cleanup').set('content-type', 'application/json').send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect((await h.api.post('/api/assets/cleanup').set('content-type', 'text/plain').send('{}')).status).toBe(415);
    expect(assetsOnDisk(h)).toEqual([path.basename(a.file)]);
  });
});

// ---------------------------------------------------------------------------
// compile snapshot + resolved graph (§5.6, §12 "Agent")
// ---------------------------------------------------------------------------

describe('compile with attachments', () => {
  it('the snapshot holds the files, the event says how to use them, the resolved graph lists them with facts', async () => {
    const h = await setup();
    const img = (await upload(h, 'layout.png', png(640, 360))).body as AssetUploadResponse;
    const wav = (await upload(h, 'kick.wav', Buffer.from('RIFF$\u0000\u0000\u0000WAVEfmt \u0010\u0000\u0000\u0000\u0001\u0000\u0001\u0000D¬\u0000\u0000\u0088X\u0001\u0000\u0002\u0000\u0010\u0000data\u0000\u0000\u0000\u0000', 'latin1'))).body as AssetUploadResponse;
    const main = (await h.api.get('/api/graph?name=main')).body.graph as GraphDoc;
    const nodeId = main.nodes[0].id;
    const withRefs: GraphDoc = {
      ...main,
      nodes: main.nodes.map((n, i) =>
        i === 0
          ? { ...n, attachments: [{ file: img.file, name: 'layout', role: 'reference', description: 'Two knobs on top' }, { file: wav.file, name: 'kick', role: 'embed', mime: 'audio/wav' }] }
          : n,
      ),
    };
    expect((await h.api.post('/api/save').set('content-type', 'application/json').send({ graphs: { main: withRefs } })).status).toBe(200);
    const compiled = await h.api.post('/api/compile').set('content-type', 'application/json').send({ graph: 'main' });
    expect(compiled.status).toBe(200);
    const id = compiled.body.compile.id as string;
    const input = path.join(h.root, 'agents/compiles', id, 'input');
    expect(fs.readFileSync(path.join(input, img.file))).toEqual(png(640, 360));
    expect(fs.existsSync(path.join(input, wav.file))).toBe(true);
    // the example assets of other graphs are not part of this snapshot
    expect(fs.readdirSync(path.join(input, 'assets')).sort()).toEqual([path.basename(img.file), path.basename(wav.file)].sort());
    const event = h.bridge.peek().find((e) => e.type === 'compile' && e.compileId === id);
    expect(event?.instructions).toContain('1 reference attachment and 1 embedded attachment');
    expect(event?.instructions).toContain(`agents/compiles/${id}/app/public/assets/<nodeId>/<file name>`);
    const resolved = (await h.api.get(`/api/resolved?name=main&compile=${id}`).set('x-halugraph-client', 'agent')).body;
    const node = resolved.nodes.find((n: { id: string }) => n.id === nodeId);
    expect(node.attachments).toEqual([
      { file: img.file, name: 'layout', role: 'reference', description: 'Two knobs on top', mime: 'image/png', size: img.size, width: 640, height: 360 },
      expect.objectContaining({ file: wav.file, name: 'kick', role: 'embed', mime: 'audio/wav', size: wav.size }),
    ]);
  });
});
