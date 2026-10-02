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
import { SiteArchiveError } from '../contracts';
import { createSupervisorClient, SiteArchiveFailure, siteArchiveByteLimit, SupervisorError } from './client';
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
async function fake(handler: http.RequestListener, o: { timeoutMs?: number; maxJsonBytes?: number; maxBundleBytes?: number; siteArchiveHeadersMs?: number } = {}): Promise<{ client: SupervisorClient; keys: unknown[] }> {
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
