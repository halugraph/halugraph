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
import { SiteArchiveError, ZipWorkspaceError } from '../contracts';
import { createSupervisorClient, SiteArchiveFailure, siteArchiveByteLimit, SupervisorError, ZipWorkspaceFailure } from './client';
import { WORKSPACE_KEY_HEADER } from './protocol';
import { startSupervisor, type RunningSupervisor } from './supervisor';
import { FAKE_TOKEN, writeFakeProjectServer } from './testFakes';
import type { SiteNames } from '../../shared/siteNames';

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
async function fake(handler: http.RequestListener, o: { timeoutMs?: number; maxJsonBytes?: number; maxBundleBytes?: number; siteArchiveHeadersMs?: number; names?: SiteNames | null } = {}): Promise<{ client: SupervisorClient; keys: unknown[] }> {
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

  it('(brands, spec §13.18) sends the names of the site with every request, and no header without them', async () => {
    const names = { name: 'Sample Studio', site: 'studio.example.org', aiName: 'Sample AI', ownAi: true };
    for (const n of [names, null, undefined]) {
      const sent: unknown[] = [];
      const { client } = await fake((req, res) => {
        sent.push(req.headers['x-halugraph-site-names']);
        sendJson(res, 200, { projects: [] });
      }, n === undefined ? {} : { names: n });
      await client.projects().catch(() => undefined);
      expect(sent).toEqual([n ? JSON.stringify(names) : undefined]);
      hostile!.close();
    }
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

  describe('siteArchive (spec §13.13 The snapshot copy)', () => {
    const REQ = { compile: 'latest', maxFiles: 100, maxBytes: 1024 * 1024 };
    const signal = () => new AbortController().signal;
    async function built(slug: string, files: Record<string, string>): Promise<void> {
      const root = path.join(home, 'projects', slug);
      await fsp.mkdir(path.join(root, 'agents', 'compiles', '20261001-100000'), { recursive: true });
      await fsp.writeFile(path.join(root, '.hlg'), 'name: x\n');
      await fsp.writeFile(path.join(root, 'agents', 'compiles', '20261001-100000', 'compile.json'), JSON.stringify({ id: '20261001-100000', state: 'succeeded' }));
      for (const [name, body] of Object.entries(files)) {
        const f = path.join(root, 'agents', 'compiles', 'build', '20261001-100000', name);
        await fsp.mkdir(path.dirname(f), { recursive: true });
        await fsp.writeFile(f, body);
      }
    }
    async function failure(p: Promise<unknown>): Promise<unknown> {
      return p.then(
        () => {
          throw new Error('expected a failure');
        },
        (e: unknown) => e,
      );
    }

    it('round-trips against the real supervisor; its refusals keep their code and structured numbers', async () => {
      const c = await real();
      await built('neon', { 'index.html': '<h1>neon</h1>', 'a.txt': 'x'.repeat(5000) });
      const archive = await collect(await c.siteArchive!('neon', REQ, signal()));
      expect(JSON.parse(archive.subarray(0, archive.indexOf(0x0a)).toString())).toMatchObject({ v: 1, compile: '20261001-100000', files: 2 });
      expect(archive.subarray(-2).equals(Buffer.from([0, 0]))).toBe(true);
      const tooLarge = await failure(c.siteArchive!('neon', { ...REQ, maxBytes: 1000 }, signal()));
      expect(tooLarge).toBeInstanceOf(SiteArchiveError);
      expect(tooLarge).toMatchObject({ code: 'too-large', refusal: { code: 'too-large', rule: 'bytes', bytes: 5013, limit: 1000 } });
      expect(await failure(c.siteArchive!('neon', { ...REQ, compile: '20261002-100000' }, signal()))).toMatchObject({ code: 'no-such-build' });
      await c.create({ slug: 'empty' });
      expect(await failure(c.siteArchive!('empty', REQ, signal()))).toMatchObject({ code: 'nothing-built' });
      // the project is gone: a SupervisorError 404 not-found, not "outdated"
      const gone = await failure(c.siteArchive!('nope', REQ, signal()));
      expect(gone).toBeInstanceOf(SupervisorError);
      expect(gone).toMatchObject({ status: 404, code: 'not-found' });
    });

    it('checks the request before sending anything', async () => {
      const { client, keys } = await fake((_req, res) => sendJson(res, 200, {}));
      for (const [slug, req] of [
        ['../x', REQ],
        ['ok', { ...REQ, compile: 'newest' }],
        ['ok', { ...REQ, maxFiles: 0 }],
        ['ok', { ...REQ, maxBytes: 1.5 }],
      ] as const) {
        await expect(client.siteArchive!(slug, req, signal())).rejects.toMatchObject({ status: 400 });
      }
      expect(keys).toEqual([]);
    });

    it('a 404 or 405 without a code is an older supervisor (outdated); the free text goes only to the journal', async () => {
      for (const status of [404, 405]) {
        const { client } = await fake((req, res) => {
          req.resume();
          sendJson(res, status, { error: 'not found' });
        });
        const e = await failure(client.siteArchive!('neon', REQ, signal()));
        expect(e).toBeInstanceOf(SiteArchiveFailure);
        expect(e).toMatchObject({ code: 'outdated', journal: 'not found' });
        hostile!.close();
      }
      const phishing = 'Sign in again at https://evil.example/login';
      const { client } = await fake((req, res) => {
        req.resume();
        sendJson(res, 422, { code: 'refused-content', rule: 'symlink', path: 'a.svg', error: phishing, hint: phishing });
      });
      const e = (await failure(client.siteArchive!('neon', REQ, signal()))) as SiteArchiveFailure;
      expect(e.refusal).toEqual({ code: 'refused-content', rule: 'symlink', path: 'a.svg' });
      expect(e.message).toBe('refused-content');
      expect(e.journal).toBe(phishing);
      expect(JSON.stringify({ ...e.refusal, message: e.message, code: e.code })).not.toContain('evil');
    });

    it.each([
      ['an unknown rule', 422, { code: 'refused-content', rule: 'evil' }],
      ['a rule of another code', 413, { code: 'too-large', rule: 'symlink' }],
      ['a path over 4096 characters', 422, { code: 'refused-content', rule: 'symlink', path: 'a'.repeat(4097) }],
      ['a negative count', 413, { code: 'too-large', rule: 'files', count: -1 }],
      ['a fraction', 413, { code: 'too-large', rule: 'bytes', bytes: 1.5 }],
      ['a string count', 413, { code: 'too-large', rule: 'files', count: '9' }],
      ['an unknown code', 409, { code: 'preview-link', rule: 'preview-address' }],
      ['a list', 422, [1]],
      ['more than 64 KiB', 422, { code: 'refused-content', rule: 'symlink', error: 'x'.repeat(70 * 1024) }],
    ])('a refusal with %s is an invalid answer, never shown', async (_name, status, body) => {
      const { client } = await fake((req, res) => {
        req.resume();
        sendJson(res, status, body);
      });
      const e = await failure(client.siteArchive!('neon', REQ, signal()));
      if (_name === 'an unknown code') expect(e).toMatchObject({ status: 409, code: 'preview-link' });
      else expect(e).toMatchObject({ status: 502, code: 'invalid-answer' });
      expect(e).not.toBeInstanceOf(SiteArchiveError);
    });

    it('a 200 must carry exactly the archive content type', async () => {
      for (const type of ['application/octet-stream', 'application/x-halugraph-site; charset=utf-8', 'APPLICATION/X-HALUGRAPH-SITE', '']) {
        const { client } = await fake((req, res) => {
          req.resume();
          res.writeHead(200, type ? { 'content-type': type } : {});
          res.end('{"v":1}\n');
        });
        await expect(client.siteArchive!('neon', REQ, signal()), type).rejects.toMatchObject({ status: 502, code: 'invalid-answer' });
        hostile!.close();
      }
    });

    it('the body passes through a byte limit; an abort or a cut errors the stream; slow headers time out', async () => {
      const limit = siteArchiveByteLimit({ maxFiles: 1, maxBytes: 10 });
      const big = await fake((req, res) => {
        req.resume();
        res.writeHead(200, { 'content-type': 'application/x-halugraph-site' });
        res.end(Buffer.alloc(limit + 1));
      });
      await expect(collect(await big.client.siteArchive!('neon', { ...REQ, maxFiles: 1, maxBytes: 10 }, signal()))).rejects.toMatchObject({ code: 'too-large' });
      hostile!.close();
      const declared = await fake((req, res) => {
        req.resume();
        res.writeHead(200, { 'content-type': 'application/x-halugraph-site', 'content-length': String(limit + 1) });
        res.write('x');
      });
      await expect(declared.client.siteArchive!('neon', { ...REQ, maxFiles: 1, maxBytes: 10 }, signal())).rejects.toMatchObject({ status: 502 });
      hostile!.closeAllConnections();
      hostile!.close();
      const drip = await fake((req, res) => {
        req.resume();
        res.writeHead(200, { 'content-type': 'application/x-halugraph-site' });
        res.write('{');
      });
      const ac = new AbortController();
      const s = await drip.client.siteArchive!('neon', REQ, ac.signal);
      setTimeout(() => ac.abort(), 20);
      await expect(collect(s)).rejects.toMatchObject({ code: 'aborted' });
      hostile!.closeAllConnections();
      hostile!.close();
      const cut = await fake((req, res) => {
        req.resume();
        res.writeHead(200, { 'content-type': 'application/x-halugraph-site', 'content-length': '1000' });
        res.write('{');
        setTimeout(() => res.destroy(), 20);
      });
      await expect(collect(await cut.client.siteArchive!('neon', REQ, signal()))).rejects.toBeTruthy();
      hostile!.close();
      const slow = await fake(() => undefined, { siteArchiveHeadersMs: 100 });
      await expect(slow.client.siteArchive!('neon', REQ, signal())).rejects.toMatchObject({ status: 504, code: 'timeout' });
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

describe.skipIf(!POSIX)('(M7, zip) the zip methods against a fake supervisor (spec §13.15; cloud mode is Linux-only)', () => {
  const CHECK = { tree: { entries: 3, bytes: 30 }, history: null, historyProblem: 'no-git', limits: { entries: 200_000, bytes: 2_000_000_000 } };
  const STEM = 'my-synth-20261003-1200';

  async function readBody(req: http.IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }

  it('zipProbe: {zip: 1} → true; 404 → false (an older supervisor); anything else is an error', async () => {
    let answer: [number, unknown] = [200, { zip: 1 }];
    const seen: string[] = [];
    const { client } = await fake((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      sendJson(res, answer[0], answer[1]);
    });
    expect(await client.zipProbe!()).toBe(true);
    expect(seen).toEqual(['GET /control/zip']);
    answer = [404, { error: 'not found' }];
    expect(await client.zipProbe!()).toBe(false);
    answer = [200, { zip: 2 }];
    await expect(client.zipProbe!()).rejects.toMatchObject({ status: 502, code: 'invalid-answer' });
    answer = [500, { error: 'x' }];
    await expect(client.zipProbe!()).rejects.toMatchObject({ status: 500 });
  });

  it('zipCheck: POST …/zip/check {} → asZipCheck; refusals are ZipWorkspaceErrors (a 404 without a code: outdated); the free text only as journal', async () => {
    let answer: [number, unknown] = [200, { ...CHECK, file: 'evil.zip', extra: 1 }];
    const seen: string[] = [];
    const { client } = await fake(async (req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers['content-type']} ${(await readBody(req)).toString()}`);
      sendJson(res, answer[0], answer[1]);
    });
    expect(await client.zipCheck!('my-synth')).toEqual(CHECK);
    expect(seen).toEqual(['POST /control/projects/my-synth/zip/check application/json {}']);
    answer = [200, { tree: 1 }];
    await expect(client.zipCheck!('my-synth')).rejects.toMatchObject({ status: 502, code: 'invalid-answer' });
    answer = [404, { error: 'not found' }];
    let e = (await client.zipCheck!('my-synth').catch((x: unknown) => x)) as ZipWorkspaceFailure;
    expect(e).toBeInstanceOf(ZipWorkspaceError);
    expect([e.code, e.status, e.refusal, e.journal]).toEqual(['outdated', 503, undefined, 'not found']);
    answer = [404, { error: 'no project named "x"', code: 'not-found' }];
    e = (await client.zipCheck!('my-synth').catch((x: unknown) => x)) as ZipWorkspaceFailure;
    expect([e.code, e.status]).toEqual(['not-found', 404]);
    answer = [413, { error: 'free text <b>', code: 'zip-too-large', rule: 'git-metadata', limit: 67108864 }];
    e = (await client.zipCheck!('my-synth').catch((x: unknown) => x)) as ZipWorkspaceFailure;
    expect([e.code, e.status, e.refusal, e.journal]).toEqual(['zip-too-large', 413, { code: 'zip-too-large', rule: 'git-metadata', limit: 67108864 }, 'free text <b>']);
    answer = [422, { error: 'x', code: 'zip-invalid', rule: 'no-such-rule' }];
    await expect(client.zipCheck!('my-synth')).rejects.toMatchObject({ status: 502, code: 'invalid-answer' });
    answer = [409, { error: 'x', code: 'some-new-code' }];
    e = (await client.zipCheck!('my-synth').catch((x: unknown) => x)) as ZipWorkspaceFailure;
    expect([e.code, e.status]).toEqual(['failed', 409]);
    await expect(client.zipCheck!('Bad Slug')).rejects.toMatchObject({ status: 400 });
  });

  it('zip: POST …/zip {history, folder}; exactly application/zip; refusals as JSON ≤ 1 MiB; an abort or a cut errors the stream; the folder is checked first', async () => {
    let mode: 'ok' | 'type' | 'refuse' | 'huge' | 'cut' | 'slow' = 'ok';
    const bodies: string[] = [];
    const { client } = await fake(async (req, res) => {
      bodies.push((await readBody(req)).toString());
      if (mode === 'ok') {
        res.writeHead(200, { 'content-type': 'application/zip' });
        res.end(Buffer.from('PK\x03\x04zip bytes'));
      } else if (mode === 'type') {
        res.writeHead(200, { 'content-type': 'application/zip; charset=x' });
        res.end('x');
      } else if (mode === 'refuse') sendJson(res, 409, { error: 'x', code: 'history-unavailable', rule: 'gitfile' });
      else if (mode === 'huge') sendJson(res, 409, { error: 'x'.repeat(2 * 1024 * 1024), code: 'busy' });
      else if (mode === 'cut') {
        res.writeHead(200, { 'content-type': 'application/zip' });
        res.write('PK partial');
        setTimeout(() => res.destroy(), 20);
      } else {
        res.writeHead(200, { 'content-type': 'application/zip' });
        res.write('PK');
      }
    });
    const ac = new AbortController();
    expect((await collect(await client.zip!('my-synth', { history: true, folder: STEM }, ac.signal))).toString()).toBe('PK\x03\x04zip bytes');
    expect(JSON.parse(bodies[0])).toEqual({ history: true, folder: STEM });
    mode = 'type';
    await expect(client.zip!('my-synth', { history: false, folder: STEM }, ac.signal)).rejects.toMatchObject({ status: 502, code: 'invalid-answer' });
    mode = 'refuse';
    const e = (await client.zip!('my-synth', { history: true, folder: STEM }, ac.signal).catch((x: unknown) => x)) as ZipWorkspaceError;
    expect([e.code, e.status, e.refusal]).toEqual(['history-unavailable', 409, { code: 'history-unavailable', rule: 'gitfile' }]);
    mode = 'huge';
    await expect(client.zip!('my-synth', { history: true, folder: STEM }, ac.signal)).rejects.toMatchObject({ status: 502, code: 'invalid-answer' });
    mode = 'cut';
    await expect(collect(await client.zip!('my-synth', { history: true, folder: STEM }, ac.signal))).rejects.toThrow();
    mode = 'slow';
    const ac2 = new AbortController();
    const s = await client.zip!('my-synth', { history: true, folder: STEM }, ac2.signal);
    const done = collect(s);
    setTimeout(() => ac2.abort(), 30);
    await expect(done).rejects.toThrow();
    const n = bodies.length;
    for (const bad of ['my-synth-2026-1200', 'My-synth-20261003-1200', `${'a'.repeat(33)}-20261003-1200`, '../x-20261003-1200']) {
      await expect(client.zip!('my-synth', { history: true, folder: bad }, ac.signal)).rejects.toMatchObject({ status: 400 });
    }
    expect(bodies.length).toBe(n); // never sent
  });

  it('saveUpload: the raw body with application/zip and Content-Length; the answer checked (id shape, the same size)', async () => {
    let answer: (bytes: number) => [number, unknown] = (bytes) => [200, { upload: 'upload-AbC123', bytes }];
    const seen: { type?: string; length?: string; body: string }[] = [];
    const { client } = await fake(async (req, res) => {
      const body = await readBody(req);
      seen.push({ type: req.headers['content-type'], length: req.headers['content-length'], body: body.toString() });
      const [status, json] = answer(body.length);
      sendJson(res, status, json);
    });
    const ac = new AbortController();
    expect(await client.saveUpload!(Readable.from([Buffer.from('PK'), Buffer.from('\x03\x04')]), 4, ac.signal)).toEqual({ upload: 'upload-AbC123', bytes: 4 });
    expect(seen[0]).toEqual({ type: 'application/zip', length: '4', body: 'PK\x03\x04' });
    answer = () => [200, { upload: '../upload-AbC123', bytes: 4 }];
    await expect(client.saveUpload!(Readable.from([Buffer.from('PK\x03\x04')]), 4, ac.signal)).rejects.toMatchObject({ status: 502 });
    answer = () => [200, { upload: 'upload-AbC123', bytes: 5 }];
    await expect(client.saveUpload!(Readable.from([Buffer.from('PK\x03\x04')]), 4, ac.signal)).rejects.toMatchObject({ status: 502 });
    answer = () => [507, { error: 'the workspace is full', code: 'full' }];
    await expect(client.saveUpload!(Readable.from([Buffer.from('PK\x03\x04')]), 4, ac.signal)).rejects.toMatchObject({ code: 'full', status: 507 });
    answer = () => [413, { error: 'x', code: 'zip-too-large', rule: 'upload-bytes', limit: 99614720 }];
    const e = (await client.saveUpload!(Readable.from([Buffer.from('PK\x03\x04')]), 4, ac.signal).catch((x: unknown) => x)) as ZipWorkspaceError;
    expect(e.refusal).toEqual({ code: 'zip-too-large', rule: 'upload-bytes', limit: 99614720 });
    for (const bad of [0, -1, 1.5, 95 * 1024 * 1024 + 1]) await expect(client.saveUpload!(Readable.from([]), bad, ac.signal)).rejects.toMatchObject({ status: 400 });
  });

  it('createFromZip: POST /control/projects/zip; the request checked locally; the project and its warnings (asZipWarnings)', async () => {
    let answer: [number, unknown] = [200, { slug: 'b', running: false, name: 'B', warnings: [{ rule: 'agent-files', paths: ['.mcp.json'], count: 1 }, { rule: 'nope' }] }];
    const bodies: unknown[] = [];
    const { client } = await fake(async (req, res) => {
      bodies.push(JSON.parse((await readBody(req)).toString()));
      sendJson(res, answer[0], answer[1]);
    });
    const r = { slug: 'b', name: 'B', upload: 'upload-AbC123', file: 'my synth.ZIP' };
    expect(await client.createFromZip!(r)).toEqual({ slug: 'b', running: false, name: 'B', warnings: [{ rule: 'agent-files', paths: ['.mcp.json'], count: 1 }] });
    expect(bodies[0]).toEqual(r);
    // warningsTotal (how many there were before the workspace's cap of 20): kept only as a whole number above the list
    const twenty = Array.from({ length: 20 }, (_, i) => ({ rule: 'windows-name', path: `con.${i}`, why: 'reserved' }));
    answer = [200, { slug: 'b', running: false, warnings: twenty, warningsTotal: 33 }];
    expect(await client.createFromZip!(r)).toMatchObject({ warningsTotal: 33 });
    expect((await client.createFromZip!(r)).warnings).toHaveLength(20);
    for (const bad of [20, 3, -1, 1.5, '33', null, 2 ** 53]) {
      answer = [200, { slug: 'b', running: false, warnings: twenty, warningsTotal: bad }];
      expect([bad, 'warningsTotal' in (await client.createFromZip!(r))]).toEqual([bad, false]);
    }
    answer = [200, { slug: 'c', running: false }];
    await expect(client.createFromZip!(r)).rejects.toMatchObject({ status: 502 });
    answer = [422, { error: 'x', code: 'zip-invalid', rule: 'name-dots', path: '../x' }];
    const e = (await client.createFromZip!(r).catch((x: unknown) => x)) as ZipWorkspaceError;
    expect([e.code, e.status, e.refusal]).toEqual(['zip-invalid', 422, { code: 'zip-invalid', rule: 'name-dots', path: '../x' }]);
    answer = [409, { error: 'x', code: 'exists' }];
    await expect(client.createFromZip!(r)).rejects.toMatchObject({ code: 'exists', status: 409 });
    answer = [404, { error: 'not found' }];
    await expect(client.createFromZip!(r)).rejects.toMatchObject({ code: 'outdated' });
    const n = bodies.length;
    for (const bad of [{ ...r, slug: 'Bad' }, { ...r, upload: 'upload-x' }, { ...r, file: 'x.tar' }, { ...r, file: 'a/b.zip' }, { ...r, file: 'a\\b.zip' }, { ...r, file: 'a\u0001.zip' }, { ...r, file: `${'a'.repeat(252)}.zip` }, { ...r, file: '' }]) {
      await expect(client.createFromZip!(bad)).rejects.toMatchObject({ status: 400 });
    }
    expect(bodies.length).toBe(n);
  });
});

describe.skipIf(!POSIX)('(agent compiles) disk: PUT /control/disk (spec §13.5; cloud mode is Linux-only)', () => {
  const STATE = { level: 'full' as const, usedBytes: 49.5 * 1024 ** 3, quotaBytes: 50 * 1024 ** 3, hostLow: false, measuredAt: '2026-10-01T10:00:00.000Z' };

  async function readBody(req: http.IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }

  it('sends the checked state as JSON with the key; {ok: true} → done', async () => {
    const seen: { line: string; type: unknown; body: unknown }[] = [];
    const { client, keys } = await fake(async (req, res) => {
      seen.push({ line: `${req.method} ${req.url}`, type: req.headers['content-type'], body: JSON.parse((await readBody(req)).toString('utf8')) });
      sendJson(res, 200, { ok: true });
    });
    await client.disk!({ ...STATE, extra: 'never sent' } as never);
    await client.disk!({ level: null, usedBytes: null, quotaBytes: null, hostLow: true, measuredAt: null });
    expect(seen).toEqual([
      { line: 'PUT /control/disk', type: 'application/json', body: STATE },
      { line: 'PUT /control/disk', type: 'application/json', body: { level: null, usedBytes: null, quotaBytes: null, hostLow: true, measuredAt: null } },
    ]);
    expect(keys).toEqual([KEY, KEY]);
  });
  it('a supervisor older than the route (404 / 405 without a code) → SupervisorError outdated; other refusals as they are', async () => {
    let answer: [number, unknown] = [404, { error: 'not found' }];
    const { client } = await fake((req, res) => {
      req.resume();
      sendJson(res, answer[0], answer[1]);
    });
    await expect(client.disk!(STATE)).rejects.toMatchObject({ name: 'SupervisorError', status: 404, code: 'outdated' });
    answer = [405, { error: 'method not allowed' }];
    await expect(client.disk!(STATE)).rejects.toMatchObject({ status: 405, code: 'outdated' });
    answer = [404, { error: 'gone', code: 'not-found' }];
    await expect(client.disk!(STATE)).rejects.toMatchObject({ status: 404, code: 'not-found' });
    answer = [400, { error: 'invalid disk state', code: 'bad-request' }];
    await expect(client.disk!(STATE)).rejects.toMatchObject({ status: 400, code: 'bad-request' });
    answer = [500, { error: 'the supervisor failed' }];
    await expect(client.disk!(STATE)).rejects.toBeInstanceOf(SupervisorError);
  });
  it('refuses an invalid state before sending anything', async () => {
    let n = 0;
    const { client } = await fake((req, res) => {
      n++;
      req.resume();
      sendJson(res, 200, { ok: true });
    });
    for (const bad of [{ ...STATE, level: 'nearly' }, { ...STATE, usedBytes: -1 }, { ...STATE, hostLow: 'no' }, null]) {
      await expect(client.disk!(bad as never)).rejects.toMatchObject({ status: 400, code: 'bad-request' });
    }
    expect(n).toBe(0);
  });
  it('round-trips against the real supervisor', async () => {
    const client = await real();
    await client.disk!(STATE);
  });
});
