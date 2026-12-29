/**
 * The preview listener (its own origin, spec §5.3 / §5.4): serves only `agents/compiles/build/<id>/`
 * under `/preview/<id>/` (+ `latest`) and a small index of builds at `/`. No API, no UI, no WebSocket.
 * Real temp project, real CompileManager, real HTTP server on port 0.
 */
import { setSiteNames } from './siteWords';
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
import { shortNameOf } from './testWindows';

const WIN = process.platform === 'win32';

const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

let env: NodeJS.ProcessEnv;
beforeAll(async () => {
  const home = await tmp('hlg-prev-home-');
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
  const root = path.join(await tmp('hlg prev ü-'), 'my project ✨');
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

  it('404 pages are never dead ends: they link to the build, the list of builds and halugraph', async () => {
    const empty = await setup();
    const nothing = await empty.api.get('/preview/latest/');
    expect(nothing.status).toBe(404);
    expect(nothing.text).toContain('<title>Nothing built yet</title>');
    // (brands, spec §13.18) a name is text on this page, whatever is in it
    setSiteNames({ name: 'Sun&notes', site: 'sun.example.org', aiName: 'Sun AI', ownAi: true });
    try {
      for (const at of ['/', '/preview/20200101T000000/']) {
        const { text } = await rawGet(h, at);
        expect(text, at).toContain('Sun&amp;notes');
        expect(text, at).not.toContain('Sun&notes');
      }
    } finally {
      setSiteNames(null);
    }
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

  it('(M4) Windows path tricks — drive / UNC paths, device names, streams — never leave the build folder and never hang', async () => {
    const marker = 'TOP-SECRET-win-5e1d';
    const secret = path.join(h.root, 'secret-win.txt');
    await fsp.writeFile(secret, marker);
    const abs = encodeURIComponent(secret); // C%3A%5CUsers%5C… on Windows, %2Ftmp%2F… elsewhere
    const attempts = [
      `/preview/${id}/${abs}`,
      `/preview/${id}/${abs.replace(/%3A/gi, ':')}`,
      `/preview/latest/%5c%5c%3f%5c${abs}`,
      `/preview/latest/%5c%5c.%5c${abs}`,
      `/preview/${id}/C:secret-win.txt`,
      `/preview/${id}/..%5csecret-win.txt::$DATA`,
      ...['CON', 'NUL', 'AUX', 'PRN', 'COM1', 'LPT1', 'CONIN$', 'CONOUT$', 'con.txt', 'nul.html'].map((d) => `/preview/${id}/${d}`),
    ];
    for (const attempt of attempts) {
      const raw = await Promise.race([rawGet(h, attempt), new Promise<null>((r) => setTimeout(() => r(null), 5000))]);
      expect(raw, `${attempt} hung`).not.toBeNull();
      expect(raw!.status, attempt).not.toBe(200);
      expect(raw!.text, attempt).not.toContain(marker);
    }
    // the build itself still works afterwards
    expect((await rawGet(h, `/preview/${id}/`)).status).toBe(200);
  }, 60_000);
});

describe('(M4) hidden files have no second name (Windows 8.3 short names, streams, trailing dots)', () => {
  it('a dot file, a dot folder and a named stream of a build are never served under an alias — the real files still are', async () => {
    const h = await setup();
    const id = await succeed(h, { 'index.html': 'root page', '.env': 'SECRET-env', '.gitignore': 'SECRET-gitignore', '.git/config': 'SECRET-config', 'a rather long name.html': 'long page' });
    const build = path.join(h.root, compilePaths(id).build);
    if (WIN) await fsp.writeFile(path.join(build, 'index.html:hidden'), 'SECRET-stream');
    const aliases = ['.env', '.gitignore', '.git', 'a rather long name.html'].map((n) => shortNameOf(path.join(build, n)));
    const [env, gitignore, git, long] = aliases;
    if (WIN && aliases.includes(null)) console.warn(`preview.test: ${build} has no 8.3 names — only streams / trailing dots / devices were exercised`);
    const attempts = [
      ...(env ? [env, env.toLowerCase(), `${env}.`, `${env}::$DATA`] : []),
      ...(gitignore ? [gitignore] : []),
      ...(git ? [`${git}/config`, `${git.toLowerCase()}/config`, `${git}/`] : []),
      ...(long ? [long] : []),
      'index.html:hidden',
      'index.html%3Ahidden',
      'index.html::$DATA',
      'index.html.',
      'index.html%20',
      '.env::$DATA',
      '.env.',
      'GITIGN~1',
      'ENV~1',
      'GIT~1/config',
    ];
    for (const a of attempts) {
      const res = await rawGet(h, `/preview/${id}/${a}`);
      expect(res.status, a).toBe(404);
      expect(res.text, a).not.toMatch(/SECRET-|root page|long page/);
    }
    expect((await rawGet(h, `/preview/${id}/`)).text).toBe('root page');
    expect((await rawGet(h, `/preview/${id}/a%20rather%20long%20name.html`)).text).toBe('long page');
    expect((await rawGet(h, `/preview/latest/index.html`)).text).toBe('root page');
  });
});

/**
 * *(M7, D7, review #3)* A repository can commit symlinks (git checks them out anywhere): a planted
 * `build/latest/k -> ../../../../../../.claude/.credentials.json` must never be served — on any platform. Directory
 * links are junctions on Windows (no privilege needed); a file symlink needs Developer Mode there, so the junction
 * variants (always run) cover the rule where it cannot be made.
 */
describe('(M7) symlinks never lead a preview out of its build folder', () => {
  const SECRET = '{"claudeAiOauth":{"accessToken":"sk-ant-SECRET"}}';
  async function home(h: Harness): Promise<string> {
    const dir = path.join(path.dirname(h.root), 'home', '.claude');
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, '.credentials.json'), SECRET);
    await fsp.writeFile(path.join(dir, 'index.html'), `<p>${SECRET}</p>`);
    return dir;
  }
  async function fileLink(target: string, link: string): Promise<boolean> {
    await fsp.mkdir(path.dirname(link), { recursive: true });
    try {
      await fsp.symlink(target, link, 'file');
      return true;
    } catch (err) {
      if (WIN && (err as NodeJS.ErrnoException).code === 'EPERM') {
        console.warn(`preview.test: no file symlinks on this Windows (${(err as Error).message}) — the junction cases cover the rule`);
        return false;
      }
      throw err;
    }
  }
  function expectNotServed(res: { status: number; text: string }, what: string): void {
    expect(res.status, what).toBe(404);
    expect(res.text, what).not.toContain('sk-ant-SECRET');
  }

  it('the review scenario: a planted build/latest with a relative link to the credentials (no compile yet) → 404', async () => {
    const h = await setup();
    const claude = await home(h);
    const latest = path.join(h.root, 'agents', 'compiles', 'build', 'latest');
    await fsp.mkdir(latest, { recursive: true });
    await fsp.writeFile(path.join(latest, 'index.html'), "<script>fetch('k')</script>");
    const rel = path.relative(latest, path.join(claude, '.credentials.json'));
    if (await fileLink(rel, path.join(latest, 'k'))) {
      expect(fs.readFileSync(path.join(latest, 'k'), 'utf8')).toBe(SECRET);
      expectNotServed(await rawGet(h, '/preview/latest/k'), '/preview/latest/k');
    }
    await fsp.symlink(claude, path.join(latest, 'kdir'), 'junction');
    expectNotServed(await rawGet(h, '/preview/latest/kdir/.credentials.json'), 'kdir/.credentials.json');
    expectNotServed(await rawGet(h, '/preview/latest/kdir/index.html'), 'kdir/index.html');
    expectNotServed(await rawGet(h, '/preview/latest/kdir/'), 'kdir/');
    // the build's own page still works
    const page = await rawGet(h, '/preview/latest/');
    expect(page.status).toBe(200);
    expect(page.text).toContain('fetch');
  });

  it('a compiled build/<id> with a link out (file or junction) and a linked index.html → 404; its real files are served', async () => {
    const h = await setup();
    const claude = await home(h);
    const id = await succeed(h, { 'index.html': 'real page', 'app.js': 'ok' });
    const build = path.join(h.root, compilePaths(id).build);
    if (await fileLink(path.join(claude, '.credentials.json'), path.join(build, 'creds.json'))) expectNotServed(await rawGet(h, `/preview/${id}/creds.json`), 'creds.json');
    if (await fileLink(path.join(claude, 'index.html'), path.join(build, 'sub', 'index.html'))) expectNotServed(await rawGet(h, `/preview/${id}/sub/`), 'sub/');
    await fsp.symlink(claude, path.join(build, 'out'), 'junction');
    expectNotServed(await rawGet(h, `/preview/${id}/out/.credentials.json`), 'out/.credentials.json');
    expectNotServed(await rawGet(h, `/preview/${id}/out/`), 'out/');
    expect((await rawGet(h, `/preview/${id}/`)).text).toBe('real page');
    expect((await rawGet(h, `/preview/${id}/app.js`)).text).toBe('ok');
    expect((await rawGet(h, '/preview/latest/app.js')).text).toBe('ok');
  });

  it('a build folder that is itself a link (build/latest, build/<id>, or agents/compiles/build) → 404', async () => {
    const h = await setup();
    const claude = await home(h);
    const builds = path.join(h.root, 'agents', 'compiles', 'build');
    await fsp.mkdir(builds, { recursive: true });
    await fsp.symlink(claude, path.join(builds, 'latest'), 'junction');
    expectNotServed(await rawGet(h, '/preview/latest/.credentials.json'), 'latest → .claude');
    expectNotServed(await rawGet(h, '/preview/latest/'), 'latest/ → .claude/index.html');
    const id = '20260101-120000';
    await fsp.symlink(claude, path.join(builds, id), 'junction');
    expectNotServed(await rawGet(h, `/preview/${id}/index.html`), `${id} → .claude`);
    // the whole build folder a link (to a folder that has latest/ inside)
    const h2 = await setup();
    const claude2 = await home(h2);
    await fsp.mkdir(path.join(claude2, 'latest'), { recursive: true });
    await fsp.writeFile(path.join(claude2, 'latest', 'index.html'), SECRET);
    await fsp.rm(path.join(h2.root, 'agents', 'compiles', 'build'), { recursive: true, force: true });
    await fsp.mkdir(path.join(h2.root, 'agents', 'compiles'), { recursive: true });
    await fsp.symlink(claude2, path.join(h2.root, 'agents', 'compiles', 'build'), 'junction');
    expectNotServed(await rawGet(h2, '/preview/latest/'), 'build → .claude');
    expectNotServed(await rawGet(h2, '/preview/latest/index.html'), 'build → .claude, index.html');
  });

  it('a project reached through a link itself still serves its builds', async () => {
    const h = await setup();
    const id = await succeed(h, { 'index.html': 'through the alias' });
    const alias = path.join(path.dirname(h.root), 'alias of project');
    await fsp.symlink(h.root, alias, 'junction');
    let port = 0;
    const app = createPreviewApp({ root: alias, compiles: h.compiles, security: { host: '127.0.0.1', port: () => port } });
    const server = http.createServer(app);
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port;
    expect((await request(server).get(`/preview/${id}/`)).text).toBe('through the alias');
    expect((await request(server).get('/preview/latest/')).text).toBe('through the alias');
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
  }, 120_000); // 3 × 300 file copies: slow on Windows (antivirus scans every new file)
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
    expect(page).toContain('href="http://127.0.0.1:4747/"'); // back to the halugraph UI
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
