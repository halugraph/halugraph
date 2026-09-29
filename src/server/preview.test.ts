/**
 * The preview listener (its own origin, spec §5.3 / §5.4): serves only `agents/compiles/build/<id>/`
 * under `/preview/<id>/` (+ `latest`) and a small index of builds at `/`. No API, no UI, no WebSocket.
 * Real temp project, real CompileManager, real HTTP server on port 0.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import WebSocket from 'ws';
import { CompileManager, compilePaths } from './compiles';
import { Git } from './git';
import { initProject } from './init';
import { PREVIEW_BUILD_HEADER, createPreviewApp } from './preview';
import { ProjectStore } from './store';

const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

let env: NodeJS.ProcessEnv;
beforeAll(async () => {
  const home = await tmp('vg-prev-home-');
  const cfg = path.join(home, 'gitconfig');
  await fsp.writeFile(cfg, '');
  env = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: home, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE']) delete env[k];
});

interface Harness {
  root: string;
  compiles: CompileManager;
  server: http.Server;
  port: number;
  url: string;
  api: ReturnType<typeof request>;
}

const servers: http.Server[] = [];
afterAll(async () => {
  for (const s of servers) s.closeAllConnections();
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  await Promise.all(tmpDirs.map((d) => fsp.rm(d, { recursive: true, force: true })));
});

async function setup(name = 'Preview <Project> ✨'): Promise<Harness> {
  const root = path.join(await tmp('vg prev ü-'), 'my project ✨');
  await initProject(root, { name, git: { env } });
  const git = new Git(root, { env });
  const store = new ProjectStore(root);
  const compiles = new CompileManager(root, store, git);
  await compiles.load();
  let port = 0;
  const app = createPreviewApp({ root, compiles, projectName: () => name, uiUrl: () => 'http://127.0.0.1:4747/', security: { host: '127.0.0.1', port: () => port } });
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as { port: number }).port;
  return { root, compiles, server, port, url: `http://127.0.0.1:${port}/`, api: request(server) };
}

async function writeBuild(h: Harness, id: string, files: Record<string, string> = { 'index.html': `<!doctype html><title>build ${id}</title>` }): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(h.root, compilePaths(id).build, rel);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, content);
  }
}

/** Request a compile, write its build, finish it successfully → the id. */
async function succeed(h: Harness, files?: Record<string, string>, graph = 'main'): Promise<string> {
  const { record } = await h.compiles.request(graph);
  await writeBuild(h, record.id, files ?? { 'index.html': `<!doctype html><title>${record.id}</title><h1>${record.id}</h1>` });
  await h.compiles.done(record.id, 'succeeded');
  return record.id;
}

function rawGet(h: Harness, urlPath: string, headers: Record<string, string> = {}): Promise<{ status: number; text: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve) => {
    http
      .get({ host: '127.0.0.1', port: h.port, path: urlPath, headers }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode!, text, headers: res.headers }));
      })
      .on('error', () => resolve({ status: 0, text: '', headers: {} }));
  });
}

describe('serving builds', () => {
  let h: Harness;
  let id: string;
  beforeAll(async () => {
    h = await setup();
  });

  it('nothing built yet → /preview/latest/ is a 404 page that says how to compile', async () => {
    const res = await h.api.get('/preview/latest/');
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/html/);
    expect(res.text).toMatch(/Compile/);
  });

  it('serves a build; directory → index.html; missing file → 404; dotfiles hidden; no-cache + nosniff', async () => {
    id = await succeed(h, { 'index.html': 'root page', 'nested/deep/index.html': 'deep page', '.secret': 'hidden', 'data.json': '{"a":1}', 'assets/app.js': 'console.log(1)' });
    const root = await h.api.get(`/preview/${id}/`);
    expect(root.text).toBe('root page');
    expect(root.headers['cache-control']).toMatch(/no-cache/);
    expect(root.headers['x-content-type-options']).toBe('nosniff');
    expect(root.headers[PREVIEW_BUILD_HEADER]).toBe(id);
    expect((await h.api.get(`/preview/${id}/nested/deep/`)).text).toBe('deep page');
    expect((await h.api.get(`/preview/${id}/missing.js`)).status).toBe(404);
    expect((await h.api.get(`/preview/${id}/.secret`)).status).toBe(404);
    expect((await h.api.get(`/preview/${id}/data.json`)).body).toEqual({ a: 1 });
    const js = await h.api.get(`/preview/${id}/assets/app.js`);
    expect(js.headers['content-type']).toMatch(/javascript/);
    expect((await h.api.head(`/preview/${id}/`)).status).toBe(200);
  });

  it('redirects /preview/<id> to /preview/<id>/ (relative asset URLs need the slash), keeping the query', async () => {
    const res = await h.api.get(`/preview/${id}`).redirects(0);
    expect([301, 302, 307, 308]).toContain(res.status);
    expect(res.headers.location).toBe(`/preview/${id}/`);
    const q = await h.api.get(`/preview/${id}?x=1`).redirects(0);
    expect(q.headers.location).toBe(`/preview/${id}/?x=1`);
  });

  it('invalid or unknown ids → 404 page', async () => {
    for (const bad of ['foo', '2026', '20260101-000000-1', 'LATEST', '20000101-000000']) {
      const res = await h.api.get(`/preview/${bad}/`);
      expect(res.status, bad).toBe(404);
      expect(res.headers['content-type'], bad).toMatch(/html/);
    }
  });

  it('404 pages are never dead ends: they link to the build, the list of builds and vibegraph', async () => {
    const empty = await setup();
    const nothing = await empty.api.get('/preview/latest/');
    expect(nothing.status).toBe(404);
    expect(nothing.text).toContain('<title>Nothing built yet</title>');
    expect(nothing.text).toContain('href="http://127.0.0.1:4747/"');

    const unknown = await h.api.get('/preview/20000101-000000/');
    expect(unknown.status).toBe(404);
    expect(unknown.text).toContain('href="/preview/latest/"');
    expect(unknown.text).toContain('href="/"');
    expect(unknown.text).toContain('href="http://127.0.0.1:4747/"');

    const missing = await h.api.get(`/preview/${id}/no/such/page.html?x=<b>`);
    expect(missing.status).toBe(404);
    expect(missing.text).toContain(`href="/preview/${id}/"`); // the build's start page
    expect(missing.text).toContain('href="/"');
    expect(missing.text).toContain('/no/such/page.html');
    expect(missing.text).not.toContain('<b>');
  });

  it('path traversal attempts never leave the build folder', async () => {
    const marker = 'TOP-SECRET-7f3a9c';
    await fsp.writeFile(path.join(h.root, 'secret.txt'), marker);
    await fsp.writeFile(path.join(h.root, 'agents', 'compiles', 'secret.txt'), marker);
    const attempts = [
      `/preview/${id}/../../../../secret.txt`,
      `/preview/${id}/..%2f..%2f..%2f..%2fsecret.txt`,
      `/preview/${id}/%2e%2e/%2e%2e/%2e%2e/%2e%2e/secret.txt`,
      `/preview/latest/..%5c..%5c..%5c..%5csecret.txt`,
      `/preview/..%2f..%2f..%2fsecret.txt/`,
      `/preview/%2e%2e/%2e%2e/secret.txt`,
      `/preview/../secret.txt`,
      `/preview/${id}/%00`,
      `/preview/${id}/....//....//secret.txt`,
      `/preview/${id}/%252e%252e/%252e%252e/secret.txt`,
      `/../secret.txt`,
      `/%2e%2e/secret.txt`,
    ];
    for (const attempt of attempts) {
      const raw = await rawGet(h, attempt);
      expect(raw.status, attempt).not.toBe(200);
      expect(raw.text, attempt).not.toContain(marker);
    }
  });
});

describe('/preview/latest/ resolves to the newest build directly', () => {
  it('serves build/<id>/ of the compile that succeeded last (not the build/latest copy)', async () => {
    const h = await setup();
    const a = await succeed(h);
    expect((await h.api.get('/preview/latest/')).text).toContain(a);
    const b = await succeed(h);
    const res = await h.api.get('/preview/latest/');
    expect(res.text).toContain(b);
    expect(res.headers[PREVIEW_BUILD_HEADER]).toBe(b);
    // build/latest being swapped (missing for a moment) does not matter
    await fsp.rm(path.join(h.root, 'agents', 'compiles', 'build', 'latest'), { recursive: true });
    expect((await h.api.get('/preview/latest/')).status).toBe(200);
    expect((await h.api.get('/preview/latest/')).text).toContain(b);
  });

  it('falls back to the build/latest folder when there is no record (or its build folder is gone)', async () => {
    const h = await setup();
    const latest = path.join(h.root, 'agents', 'compiles', 'build', 'latest');
    await fsp.mkdir(latest, { recursive: true });
    await fsp.writeFile(path.join(latest, 'index.html'), 'made by hand');
    const res = await h.api.get('/preview/latest/');
    expect(res.text).toBe('made by hand');
    expect(res.headers[PREVIEW_BUILD_HEADER]).toBe('latest');

    const id = await succeed(h, { 'index.html': 'from the compile' });
    expect((await h.api.get('/preview/latest/')).headers[PREVIEW_BUILD_HEADER]).toBe(id);
    await fsp.rm(path.join(h.root, compilePaths(id).build), { recursive: true });
    const fallback = await h.api.get('/preview/latest/');
    expect(fallback.status).toBe(200);
    expect(fallback.text).toBe('from the compile'); // the copy in build/latest
    expect(fallback.headers[PREVIEW_BUILD_HEADER]).toBe('latest');
  });

  it('never 404s while a new build is copied into build/latest (swap window)', async () => {
    const h = await setup();
    await succeed(h, { 'index.html': 'first' });
    for (let round = 0; round < 3; round++) {
      const { record } = await h.compiles.request('main');
      const files: Record<string, string> = { 'index.html': `round ${round}` };
      for (let i = 0; i < 300; i++) files[`assets/chunk-${i}.js`] = `// ${i}`;
      await writeBuild(h, record.id, files);
      let finished = false;
      const done = h.compiles.done(record.id, 'succeeded').finally(() => (finished = true));
      const statuses: number[] = [];
      while (!finished) {
        statuses.push((await rawGet(h, '/preview/latest/')).status);
      }
      await done;
      statuses.push((await rawGet(h, '/preview/latest/')).status);
      expect(statuses.length).toBeGreaterThan(1);
      expect(statuses.every((s) => s === 200), statuses.join(',')).toBe(true);
      expect((await h.api.get('/preview/latest/')).text).toBe(`round ${round}`);
    }
  });
});

describe('the index of builds', () => {
  it('at / and /preview/: empty state, then every build (newest first) with graph, summary and links', async () => {
    const h = await setup();
    for (const p of ['/', '/preview/', '/preview']) {
      const empty = await h.api.get(p);
      expect(empty.status, p).toBe(200);
      expect(empty.headers['content-type']).toMatch(/html/);
      expect(empty.text).toMatch(/Nothing has been built yet/);
      expect(empty.text).toContain('Preview &lt;Project&gt; ✨'); // escaped project name
    }
    const first = await succeed(h, undefined, 'examples/synth');
    const { record } = await h.compiles.request('main');
    await writeBuild(h, record.id);
    await h.compiles.done(record.id, 'succeeded', 'a <b>bold</b> summary');
    const failed = (await h.compiles.request('main')).record.id;
    await h.compiles.done(failed, 'failed');
    const page = (await h.api.get('/')).text;
    expect(page).toContain(`href="/preview/latest/"`);
    expect(page).toContain(`href="/preview/${first}/"`);
    expect(page).toContain(`href="/preview/${record.id}/"`);
    expect(page).not.toContain(`/preview/${failed}/`);
    expect(page).toContain('examples/synth');
    expect(page).toContain('a &lt;b&gt;bold&lt;/b&gt; summary');
    expect(page.indexOf(`href="/preview/${record.id}/"`)).toBeLessThan(page.indexOf(`href="/preview/${first}/"`)); // newest first
    expect(page).toContain('href="http://127.0.0.1:4747/"'); // back to the vibegraph UI
  });
});

describe('only previews: no API, no UI, no WebSocket', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await setup();
    await succeed(h);
  });

  it.each(['/api/project', '/api/state', '/api/all', '/index.html', '/assets/index.js', '/ws', '/a/b', '/preview-latest'])('GET %s → 404 page', async (p) => {
    const res = await h.api.get(p);
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/html/);
    expect(res.text).not.toContain('"root"');
  });

  it.each(['post', 'put', 'delete', 'patch'] as const)('%s → 405 (read-only origin), also with JSON', async (method) => {
    for (const p of ['/api/shutdown', '/preview/latest/', '/']) {
      const res = await h.api[method](p).set('content-type', 'application/json').send('{}');
      expect(res.status, `${method} ${p}`).toBe(405);
      expect(res.headers.allow).toBe('GET, HEAD');
    }
  });

  it('refuses WebSocket upgrades', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${h.port}/ws`);
    const outcome = await new Promise<string>((resolve) => {
      ws.once('open', () => resolve('open'));
      ws.once('unexpected-response', (_req, res) => resolve(`http ${res.statusCode}`));
      ws.once('error', () => resolve('error'));
    });
    ws.terminate();
    expect(outcome).not.toBe('open');
  });

  it('Host header check (DNS rebinding) and foreign origins → 403', async () => {
    expect((await rawGet(h, '/preview/latest/', { host: 'evil.example' })).status).toBe(403);
    expect((await rawGet(h, '/preview/latest/', { host: `localhost:${h.port}` })).status).toBe(200);
    expect((await rawGet(h, '/preview/latest/', { origin: 'https://evil.example' })).status).toBe(403);
    expect((await rawGet(h, '/preview/latest/', { origin: `http://127.0.0.1:${h.port}` })).status).toBe(200);
  });
});
