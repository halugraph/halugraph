/**
 * createSupervisorClient against the real supervisor (fake project servers) and against a hostile one.
 * Linux / macOS only: cloud mode is Linux-only (spec §13); `cloudPlatformProblem` is tested on every OS.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { removeTree } from '../../server/testSpawn';
import type { SupervisorClient } from '../contracts';
import { createSupervisorClient, SupervisorError } from './client';
import { WORKSPACE_KEY_HEADER } from './protocol';
import { startSupervisor, type RunningSupervisor } from './supervisor';
import { FAKE_TOKEN, writeFakeProjectServer } from './testFakes';

const POSIX = process.platform !== 'win32';
const KEY = 'c'.repeat(43);
let dir: string;
let home: string;
let sup: RunningSupervisor | null = null;
let hostile: http.Server | null = null;

function env(): NodeJS.ProcessEnv {
  return { ...process.env, HOME: home, HALUGRAPH_HOME: path.join(dir, 'hlg-home'), GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
}

const START = (slug: string) => ({
  hosted: {
    publicUrl: `http://hlg.localhost:8080/artist/${slug}/`,
    basePath: `/artist/${slug}`,
    storageScope: '42.abcdefabcdef',
    login: 'artist',
    project: slug,
    dashboardUrl: 'http://hlg.localhost:8080/artist/',
    signInUrl: 'http://hlg.localhost:8080/_/auth/login',
    version: '0.1.0',
  },
  previewBaseUrl: 'http://abcdefghijklmnop.hlgpv.localhost:8080/preview/',
  publicOrigin: 'http://hlg.localhost:8080',
  maxAttachmentMb: 50,
  codexSandbox: 'none' as const,
});

async function real(maxRunningProjects = 4): Promise<SupervisorClient> {
  sup = await startSupervisor({ home, host: '127.0.0.1', port: 0, key: KEY, clock: { now: () => Date.UTC(2026, 9, 1) }, identity: { id: 1, login: 'artist' }, env: env(), command: await writeFakeProjectServer(dir), stopGraceMs: 1000, pollMs: 20, maxRunningProjects });
  return createSupervisorClient({ host: '127.0.0.1', port: sup.port, key: KEY });
}

/** A supervisor that answers `handler` (records the key it was sent). */
async function fake(handler: http.RequestListener, o: { timeoutMs?: number; maxJsonBytes?: number; maxBundleBytes?: number } = {}): Promise<{ client: SupervisorClient; keys: unknown[] }> {
  const keys: unknown[] = [];
  hostile = http.createServer((req, res) => {
    keys.push(req.headers[WORKSPACE_KEY_HEADER]);
    handler(req, res);
  });
  await new Promise<void>((r) => hostile!.listen(0, '127.0.0.1', r));
  return { client: createSupervisorClient({ host: '127.0.0.1', port: (hostile.address() as AddressInfo).port, key: KEY, ...o }), keys };
}

const sendJson = (res: http.ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg sv client-'));
  home = path.join(dir, 'home');
});
afterEach(async () => {
  await sup?.close();
  sup = null;
  hostile?.closeAllConnections();
  hostile?.close();
  hostile = null;
  await removeTree(dir);
});

describe.skipIf(!POSIX)('createSupervisorClient (cloud mode is Linux-only, spec §13)', () => {
  it('every control route round-trips against the real supervisor', async () => {
    const c = await real();
    expect(await c.projects()).toEqual([]);
    expect(await c.create({ slug: 'p1', name: 'Project One' })).toEqual({ slug: 'p1', name: 'Project One', running: false });
    expect(await c.project('p1')).toMatchObject({ slug: 'p1', running: false });
    expect(await c.project('nope')).toBeNull();
    const started = await c.start('p1', START('p1'));
    expect(started).toMatchObject({ slug: 'p1', running: true, terminalToken: FAKE_TOKEN });
    expect((await c.projects()).map((p) => [p.slug, p.running])).toEqual([['p1', true]]);
    expect(await c.git('p1')).toMatchObject({ branch: 'main' });
    expect(await c.activity()).toMatchObject({ projects: [{ slug: 'p1' }] });
    expect(await c.pull('p1', 'main', Readable.from([Buffer.from('bundle bytes')]))).toEqual({ merged: true, fastForward: true, head: 'b'.repeat(40) });
    await c.stop('p1');
    expect((await c.project('p1'))?.running).toBe(false);

    // bundle → import round trip through the client's streams
    const root = path.join(home, 'projects', 'p1');
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root, env: env(), encoding: 'utf8' }).trim();
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, env: env(), encoding: 'utf8' }).trim();
    const bundle = await collect(await c.bundle('p1', branch));
    expect(bundle.subarray(0, 15).toString()).toBe('# v2 git bundle');
    expect(await c.importBundle({ slug: 'p2', branch }, Readable.from([bundle]))).toEqual({ slug: 'p2', name: 'Project One', running: false });
    await c.setTracking('p1', branch, head);
    expect(execFileSync('git', ['rev-parse', `refs/remotes/github/${branch}`], { cwd: root, env: env(), encoding: 'utf8' }).trim()).toBe(head);

    expect(await c.rename('p2', 'p3')).toMatchObject({ slug: 'p3' });
    expect((await c.trash('p3')).trashedAs).toMatch(/^p3-\d{8}T\d{6}Z$/);
    const usage = await c.usage();
    expect(usage.projects.map((p) => p.slug)).toEqual(['p1']);
    expect(usage.trashBytes).toBeGreaterThan(0);
    await c.emptyTrash();
    await c.shutdown();
    await sup!.closed;
  });

  it('refusals become SupervisorErrors with status, code, hint, running and pid', async () => {
    const c = await real(1);
    await c.create({ slug: 'a1' });
    await c.create({ slug: 'b1' });
    await c.start('a1', START('a1'));
    const err = await c.start('b1', START('b1')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SupervisorError);
    expect(err).toMatchObject({ status: 409, code: 'too-many-projects', running: ['a1'] });
    await expect(c.create({ slug: 'a1' })).rejects.toMatchObject({ status: 409, code: 'exists' });
    await expect(c.git('b1')).rejects.toMatchObject({ status: 409, code: 'not-running' });
    await expect(c.bundle('a1', 'no-such-branch')).rejects.toMatchObject({ status: 404 });
  });

  it('checks names before sending anything', async () => {
    const { client, keys } = await fake((_req, res) => sendJson(res, 200, {}));
    await expect(client.project('../x')).rejects.toMatchObject({ status: 400 });
    await expect(client.bundle('ok', '-f')).rejects.toMatchObject({ status: 400 });
    await expect(client.pull('ok', 'a:b', Readable.from([]))).rejects.toMatchObject({ status: 400 });
    await expect(client.setTracking('ok', 'main', 'HEAD')).rejects.toMatchObject({ status: 400 });
    await expect(client.rename('ok', 'BAD')).rejects.toMatchObject({ status: 400 });
    expect(keys).toEqual([]);
  });

  it('sends the key on every request', async () => {
    const { client, keys } = await fake((_req, res) => sendJson(res, 200, { projects: [] }));
    await client.projects();
    expect(keys).toEqual([KEY]);
  });

  describe('a hostile supervisor', () => {
    const shapes: [string, (c: SupervisorClient) => Promise<unknown>, unknown][] = [
      ['projects', (c) => c.projects(), { projects: [{ slug: '../etc', running: true }] }],
      ['projects not a list', (c) => c.projects(), { projects: 'x' }],
      ['project of another slug', (c) => c.project('p1'), { slug: 'p2', running: false }],
      ['start without token', (c) => c.start('p1', START('p1')), { slug: 'p1', running: true, port: 5, previewPort: 6 }],
      ['start with a bad token', (c) => c.start('p1', START('p1')), { slug: 'p1', running: true, port: 5, previewPort: 6, terminalToken: '<script>' }],
      ['git', (c) => c.git('p1'), { branch: 5 }],
      ['activity', (c) => c.activity(), { lastActivityAt: 'soon', projects: [] }],
      ['usage', (c) => c.usage(), { projects: [], trashBytes: -5, measuredAt: '2026-10-01T00:00:00.000Z' }],
      ['trash of another slug', (c) => c.trash('p1'), { trashedAs: 'p2-20261001T000000Z' }],
      ['trash path', (c) => c.trash('p1'), { trashedAs: '../../etc' }],
      ['pull', (c) => c.pull('p1', 'main', Readable.from([Buffer.from('x')])), { merged: 'yes' }],
    ];
    it.each(shapes)('invalid shape: %s → 502', async (_name, run, body) => {
      const { client } = await fake((req, res) => {
        req.resume();
        req.on('end', () => sendJson(res, 200, body));
      });
      await expect(run(client)).rejects.toMatchObject({ status: 502, code: 'invalid-answer' });
    });
    it('a non-JSON answer, an oversized answer and huge headers are refused', async () => {
      const html = await fake((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<script>alert(1)</script>');
      });
      await expect(html.client.projects()).rejects.toMatchObject({ status: 502 });
      hostile!.close();
      // valid JSON under another content type is refused just the same
      const typed = await fake((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('{"projects":[]}');
      });
      await expect(typed.client.projects()).rejects.toMatchObject({ status: 502, code: 'invalid-answer' });
      hostile!.close();
      const big = await fake((_req, res) => sendJson(res, 200, { projects: [], pad: 'x'.repeat(4096) }), { maxJsonBytes: 1024 });
      await expect(big.client.projects()).rejects.toMatchObject({ status: 502 });
      hostile!.close();
      const headers = await fake((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json', 'x-big': 'y'.repeat(20 * 1024) });
        res.end('{"projects":[]}');
      });
      await expect(headers.client.projects()).rejects.toMatchObject({ status: 502, code: 'unreachable' });
    });
    it('a slow answer times out (504)', async () => {
      const { client } = await fake(() => undefined, { timeoutMs: 100 });
      await expect(client.projects()).rejects.toMatchObject({ status: 504, code: 'timeout' });
    });
    it('a connection refused is 502 unreachable', async () => {
      const { client } = await fake(() => undefined);
      hostile!.close();
      hostile = null;
      await new Promise((r) => setTimeout(r, 20));
      await expect(client.projects()).rejects.toMatchObject({ status: 502, code: 'unreachable' });
    });
    it('a bundle over the limit errors the stream; a bundle answered as JSON is refused', async () => {
      const { client } = await fake(
        (req, res) => {
          req.resume();
          res.writeHead(200, { 'content-type': 'application/x-git-bundle' });
          res.end(Buffer.alloc(5000, 1));
        },
        { maxBundleBytes: 1000 },
      );
      const s = await client.bundle('p1', 'main');
      await expect(collect(s)).rejects.toMatchObject({ code: 'too-large' });
      hostile!.close();
      const json = await fake((req, res) => {
        req.resume();
        sendJson(res, 200, { not: 'a bundle' });
      });
      await expect(json.client.bundle('p1', 'main')).rejects.toMatchObject({ status: 502 });
    });
    it('a bundle cut short by the workspace errors the stream', async () => {
      const { client } = await fake((req, res) => {
        req.resume();
        res.writeHead(200, { 'content-type': 'application/x-git-bundle', 'content-length': '100000' });
        res.write(Buffer.alloc(1000));
        setTimeout(() => res.destroy(), 20);
      });
      const s = await client.bundle('p1', 'main');
      await expect(collect(s)).rejects.toBeTruthy();
    });
    it('an abort signal cancels a bundle in flight', async () => {
      const { client } = await fake((req, res) => {
        req.resume();
        res.writeHead(200, { 'content-type': 'application/x-git-bundle' });
        res.write(Buffer.alloc(1000));
      });
      const ac = new AbortController();
      const s = await client.bundle('p1', 'main', ac.signal);
      setTimeout(() => ac.abort(), 20);
      await expect(collect(s)).rejects.toMatchObject({ code: 'aborted' });
    });
  });

  describe('createFromTemplate (spec §13.8 New project from a template)', () => {
    const template = { id: 'haluworld', url: 'https://github.com/acme/haluworld.git' };

    it('POST /control/projects/template with the request as JSON; the answer is the project (a slow clone is no timeout)', async () => {
      const seen: { method?: string; url?: string; body: string }[] = [];
      const { client, keys } = await fake(
        (req, res) => {
          let body = '';
          req.on('data', (c: Buffer) => (body += c.toString('utf8')));
          req.on('end', () => {
            seen.push({ method: req.method, url: req.url, body });
            // longer than the client's default timeout: a template's clone gets at least 7 minutes
            setTimeout(() => sendJson(res, 200, { slug: 'hello', name: 'Hello', running: false }), 300);
          });
        },
        { timeoutMs: 100 },
      );
      const req = { slug: 'hello', name: 'Hello', description: 'd ✨', template: { ...template, branch: 'stable', insecureHttp: false } };
      expect(await client.createFromTemplate(req)).toEqual({ slug: 'hello', name: 'Hello', running: false });
      expect(seen).toEqual([{ method: 'POST', url: '/control/projects/template', body: JSON.stringify(req) }]);
      expect(keys).toEqual([KEY]);
    });

    it('refuses locally (never sends) an invalid slug, template id, branch or URL', async () => {
      const { client, keys } = await fake((_req, res) => sendJson(res, 200, { slug: 'hello', running: false }));
      const bad = [
        { slug: 'Bad', template },
        { slug: 'hello', template: { ...template, id: 'Not A Slug' } },
        { slug: 'hello', template: { ...template, id: '' } },
        { slug: 'hello', template: { ...template, branch: '-f' } },
        { slug: 'hello', template: { ...template, url: 'ssh://git@github.com/a/b.git' } },
        { slug: 'hello', template: { ...template, url: 'https://github.com/<owner>/haluworld.git' } },
        { slug: 'hello', template: { ...template, url: 'http://127.0.0.1:9/a.git' } }, // http without insecureHttp
        { slug: 'hello', template: { ...template, url: 'http://example.org/a.git', insecureHttp: true } },
      ];
      for (const r of bad) await expect(client.createFromTemplate(r), JSON.stringify(r)).rejects.toMatchObject({ status: 400, code: 'bad-request' });
      expect(keys).toEqual([]);
      // http on loopback with insecureHttp is sent
      await client.createFromTemplate({ slug: 'hello', template: { ...template, url: 'http://127.0.0.1:9/a.git', insecureHttp: true } });
      expect(keys).toEqual([KEY]);
    });

    it('the supervisor\'s refusals keep their status and code; an older supervisor\'s 405 has none; another slug is an invalid answer', async () => {
      const answers: [number, unknown][] = [
        [409, { error: 'nope', code: 'not-a-project' }],
        [502, { error: 'fetch failed', code: 'template-unavailable' }],
        [413, { error: 'big', code: 'template-too-large' }],
        [422, { error: 'link', code: 'template-invalid' }],
        [504, { error: 'slow', code: 'timeout' }],
        [507, { error: 'full', code: 'full' }],
        [405, { error: 'method not allowed' }],
        [404, { error: 'not found' }],
        [200, { slug: 'other', running: false }],
      ];
      let i = 0;
      const { client } = await fake((req, res) => {
        req.resume();
        req.on('end', () => {
          const [status, body] = answers[i++];
          sendJson(res, status, body);
        });
      });
      const r = { slug: 'hello', template };
      await expect(client.createFromTemplate(r)).rejects.toMatchObject({ status: 409, code: 'not-a-project' });
      await expect(client.createFromTemplate(r)).rejects.toMatchObject({ status: 502, code: 'template-unavailable' });
      await expect(client.createFromTemplate(r)).rejects.toMatchObject({ status: 413, code: 'template-too-large' });
      await expect(client.createFromTemplate(r)).rejects.toMatchObject({ status: 422, code: 'template-invalid' });
      await expect(client.createFromTemplate(r)).rejects.toMatchObject({ status: 504, code: 'timeout' });
      await expect(client.createFromTemplate(r)).rejects.toMatchObject({ status: 507, code: 'full' });
      const old = (await client.createFromTemplate(r).catch((e: unknown) => e)) as SupervisorError;
      expect(old).toBeInstanceOf(SupervisorError);
      expect([old.status, old.code]).toEqual([405, undefined]);
      await expect(client.createFromTemplate(r)).rejects.toMatchObject({ status: 404, code: undefined });
      await expect(client.createFromTemplate(r)).rejects.toMatchObject({ status: 502, code: 'invalid-answer' });
    });
  });

  it('writes no file of its own', async () => {
    const before = fs.readdirSync(dir).sort();
    const { client } = await fake((_req, res) => sendJson(res, 200, { projects: [] }));
    await client.projects();
    expect(fs.readdirSync(dir).sort()).toEqual(before);
  });
});
