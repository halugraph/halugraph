/**
 * The supervisor's control API, key check and proxy (spec §13.1) against fake project servers
 * (testFakes.ts); supervisor.real.test.ts runs real project servers. Linux / macOS only: cloud mode is
 * Linux-only (spec §13); the platform rule itself (`cloudPlatformProblem`) is tested on every OS.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pidAlive } from '../../server/terminal/killTree';
import { removeTree } from '../../server/testSpawn';
import type { Clock } from '../contracts';
import { WORKSPACE_KEY_HEADER } from './protocol';
import { startAnonymousGitServer, type AnonymousGitServer } from '../testing/fakeGitHttp';
import { descendantProcesses } from '../testing/harness';
import { ProjectDirs } from './projects';
import { BUNDLE_TMP_DIR, diskFolderName, parseSupervisorArgs, readKeyFile, runSupervisor, saveBody, startSupervisor, type RunningSupervisor, type SupervisorOptions } from './supervisor';
import { FAKE_TOKEN, writeFakeProjectServer } from './testFakes';
import { AI_DIR_IN_CONTAINER, AI_FORWARD_PORT, AI_SOCKET_IN_CONTAINER, aiErrorBody } from '../../shared/halugraphAi';
import { aiKeyOf } from '../aiKey';
import { aiOpencodeConfig, aiOpencodeLauncher } from './aiOpencode';
import { SITE_NAMES_HEADER } from '../../shared/siteNames';

const POSIX = process.platform !== 'win32';
const KEY = 'k'.repeat(43);
let dir: string;
let home: string;
let now: number;
const clock: Clock = { now: () => now };
let sup: RunningSupervisor | null = null;
const logs: string[] = [];

function env(): NodeJS.ProcessEnv {
  return { ...process.env, HOME: home, HALUGRAPH_HOME: path.join(dir, 'hlg-home'), GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
}

async function start(extra: Partial<SupervisorOptions> = {}): Promise<RunningSupervisor> {
  sup = await startSupervisor({
    home,
    host: '127.0.0.1',
    port: 0,
    key: KEY,
    clock,
    log: (l) => logs.push(l),
    identity: { id: 42, login: 'artist', name: 'An Artist' },
    env: env(),
    command: await writeFakeProjectServer(dir),
    stopGraceMs: 1500,
    pollMs: 20,
    ...extra,
  });
  return sup;
}

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

function call(method: string, urlPath: string, o: { key?: string | null; json?: unknown; body?: Buffer | string; headers?: Record<string, string> } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (o.key !== null) headers[WORKSPACE_KEY_HEADER] = o.key ?? KEY;
    let payload: Buffer | undefined;
    if (o.json !== undefined) {
      payload = Buffer.from(JSON.stringify(o.json));
      headers['content-type'] = 'application/json';
    } else if (o.body !== undefined) payload = Buffer.from(o.body);
    if (payload) headers['content-length'] = String(payload.length);
    const req = http.request({ host: '127.0.0.1', port: sup!.port, method, path: urlPath, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        let json: unknown = null;
        try {
          json = JSON.parse(body.toString('utf8'));
        } catch {
          // not JSON
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(payload);
  });
}

const START = (slug: string) => ({
  hosted: {
    publicUrl: `http://hlg.localhost:8080/artist/${slug}/`,
    basePath: `/artist/${slug}`,
    storageScope: `42.${'a'.repeat(12)}`,
    login: 'artist',
    project: slug,
    dashboardUrl: 'http://hlg.localhost:8080/artist/',
    signInUrl: 'http://hlg.localhost:8080/_/auth/login',
    version: '0.1.0',
  },
  previewBaseUrl: 'http://abcdefghijklmnop.hlgpv.localhost:8080/preview/',
  publicOrigin: 'http://hlg.localhost:8080',
  maxAttachmentMb: 50,
  codexSandbox: 'none',
});

async function fakeProject(slug: string, markers: string[] = []): Promise<string> {
  const root = path.join(home, 'projects', slug);
  await fsp.mkdir(root, { recursive: true });
  await fsp.writeFile(path.join(root, '.hlg'), `name: ${slug} name\n`);
  for (const m of markers) await fsp.writeFile(path.join(root, m), '');
  return root;
}

function rawRequest(text: string): Promise<{ data: string; closed: boolean }> {
  return new Promise((resolve) => {
    const s = net.connect(sup!.port, '127.0.0.1');
    let data = '';
    const timer = setTimeout(() => {
      s.destroy();
      resolve({ data, closed: false });
    }, 3000);
    s.on('data', (d) => (data += d.toString('latin1')));
    s.on('close', () => {
      clearTimeout(timer);
      resolve({ data, closed: true });
    });
    s.on('error', () => undefined);
    s.write(text);
  });
}

/** Poll `fn` until it is true (≤ `ms`). */
async function until(fn: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 20));
  }
  return true;
}

function keyed(line: string): string {
  return `${line}\r\nHost: x\r\n${WORKSPACE_KEY_HEADER}: ${KEY}\r\nConnection: close\r\n\r\n`;
}

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg sv é-'));
  home = path.join(dir, 'home');
  now = Date.UTC(2026, 9, 1, 12, 0, 0);
  logs.length = 0;
});
afterEach(async () => {
  await sup?.close();
  sup = null;
  await removeTree(dir);
});

describe.skipIf(!POSIX)('supervisor (cloud mode is Linux-only, spec §13)', () => {
  describe('the workspace key (spec §13.1)', () => {
    it('refuses a missing or wrong key with 403 and closes the connection; the right key passes', async () => {
      await start();
      for (const key of [null, '', 'x', KEY.slice(1), `${KEY}x`, KEY.toUpperCase()]) {
        const r = await call('GET', '/control/projects', { key });
        expect(r.status, String(key)).toBe(403);
        expect(r.headers.connection).toBe('close');
      }
      expect((await call('GET', '/control/projects')).status).toBe(200);
      // keep-alive is not honoured for a refused request: the server closes the socket
      const raw = await rawRequest('GET /control/projects HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n');
      expect(raw.data).toMatch(/^HTTP\/1\.1 403/);
      expect(raw.closed).toBe(true);
    });
    it('also guards the proxy, upgrades and unknown paths', async () => {
      await start();
      await fakeProject('p1');
      expect((await call('POST', '/control/projects/p1/start', { json: START('p1') })).status).toBe(200);
      expect((await call('GET', '/p/p1/anything', { key: null })).status).toBe(403);
      expect((await call('GET', '/pv/p1/preview/', { key: 'nope' })).status).toBe(403);
      expect((await call('GET', '/nothing', { key: null })).status).toBe(403);
      const up = await rawRequest('GET /p/p1/ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
      expect(up.data).toMatch(/^HTTP\/1\.1 403/);
      expect(up.closed).toBe(true);
      expect(fs.existsSync(path.join(home, 'projects', 'p1', 'fake-upgrade.json'))).toBe(false);
    });
    it('a duplicated key header does not pass', async () => {
      await start();
      const raw = await rawRequest(`GET /control/projects HTTP/1.1\r\nHost: x\r\n${WORKSPACE_KEY_HEADER}: ${KEY}\r\n${WORKSPACE_KEY_HEADER}: ${KEY}\r\n\r\n`);
      expect(raw.data).toMatch(/^HTTP\/1\.1 403/);
    });
    it('the key comes from a key file only, never from the environment', async () => {
      const f = path.join(dir, 'workspace.key');
      await fsp.writeFile(f, `${KEY}\n`, { mode: 0o600 });
      expect(await readKeyFile(f)).toBe(KEY);
      await fsp.writeFile(f, 'short');
      await expect(readKeyFile(f)).rejects.toThrow(/valid workspace key/);
      await expect(readKeyFile(dir)).rejects.toThrow();
      const args = parseSupervisorArgs(['--listen', '127.0.0.1:0'], { HALUGRAPH_WORKSPACE_KEY: KEY } as NodeJS.ProcessEnv);
      expect(typeof args === 'object' && args.keyFile).toBe('/run/halugraph/workspace.key');
    });
  });

  describe('flags', () => {
    it('parses every flag and refuses unknown ones', () => {
      const a = parseSupervisorArgs(['--listen', '127.0.0.1:0', '--key-file', '/k', '--home', '/h', '--max-running-projects', '2', '--user-id', '7', '--login', 'Abc', '--name', 'N', '--no-skel', '--exit-with-stdin'], {});
      // (halugraph AI) the --ai-* defaults are Docker's: wsd's command line stays as it is
      const ai = { listen: { host: '127.0.0.1', port: 7078 }, socketPath: '/run/halugraph/ai/gemini.sock', dir: '/tmp/halugraph-ai' };
      expect(a).toEqual({ listen: { host: '127.0.0.1', port: 0 }, keyFile: '/k', home: path.resolve('/h'), maxRunningProjects: 2, identity: { id: 7, login: 'abc', name: 'N' }, skelDir: null, exitWithStdin: true, ai });
      expect(parseSupervisorArgs([], { HOME: '/x', HALUGRAPH_USER_ID: '9', HALUGRAPH_USER_LOGIN: 'z' })).toMatchObject({ listen: { host: '0.0.0.0', port: 7070 }, identity: { id: 9, login: 'z' }, home: path.resolve('/x') });
      expect(parseSupervisorArgs(['--bogus'], {})).toMatch(/unknown argument/);
      expect(parseSupervisorArgs(['--listen'], {})).toMatch(/needs a value/);
      expect(parseSupervisorArgs(['--listen', 'nope'], {})).toMatch(/--listen/);
      expect(parseSupervisorArgs(['--max-running-projects', '0'], {})).toMatch(/max-running/);
      expect(parseSupervisorArgs(['--user-id', 'x', '--login', 'a'], {})).toMatch(/user-id/);
    });
    it('(halugraph AI, spec §13.17 The supervisor) --ai-listen (loopback only), --ai-socket and --ai-dir (absolute)', () => {
      expect(AI_FORWARD_PORT).toBe(7078);
      expect(parseSupervisorArgs([], {})).toMatchObject({ ai: { listen: { host: '127.0.0.1', port: AI_FORWARD_PORT }, socketPath: AI_SOCKET_IN_CONTAINER, dir: AI_DIR_IN_CONTAINER } });
      // the process backend's flags (src/cloud/wsd/local.ts)
      const dev = parseSupervisorArgs(['--ai-listen', '127.0.0.1:0', '--ai-socket', '/data dir/run/7/ai/gemini.sock', '--ai-dir', '/data dir/run/7/ai-files'], {});
      expect(dev).toMatchObject({ ai: { listen: { host: '127.0.0.1', port: 0 }, socketPath: '/data dir/run/7/ai/gemini.sock', dir: '/data dir/run/7/ai-files' } });
      expect(parseSupervisorArgs(['--ai-listen', '[::1]:7078'], {})).toMatchObject({ ai: { listen: { host: '::1', port: 7078 } } });
      expect(parseSupervisorArgs(['--ai-listen', '127.0.0.2:7078'], {})).toMatchObject({ ai: { listen: { host: '127.0.0.2', port: 7078 } } });
      for (const bad of ['0.0.0.0:7078', '[::]:7078', '10.0.0.1:7078', 'localhost:7078', '172.17.0.2:7078', 'nope', '127.0.0.1']) {
        expect(parseSupervisorArgs(['--ai-listen', bad], {}), bad).toMatch(/--ai-listen/);
      }
      for (const [flag, bad] of [['--ai-socket', 'gemini.sock'], ['--ai-socket', './ai/gemini.sock'], ['--ai-dir', 'halugraph-ai'], ['--ai-dir', '']] as const) {
        expect(parseSupervisorArgs([flag, bad], {}), `${flag} ${bad}`).toMatch(new RegExp(flag));
      }
      expect(parseSupervisorArgs(['--ai-dir'], {})).toMatch(/needs a value/);
    });
    it('(halugraph AI) a forwarder on another address than loopback is a usage error: exit 2, nothing started', async () => {
      const err: string[] = [];
      const spy = vi.spyOn(process.stderr, 'write').mockImplementation((s: string | Uint8Array) => {
        err.push(String(s));
        return true;
      });
      try {
        expect(await runSupervisor(['--ai-listen', '0.0.0.0:7078'])).toBe(2);
      } finally {
        spy.mockRestore();
      }
      expect(err.join('')).toMatch(/--ai-listen/);
    });
    it('--public-host: the host of a password user\'s user.email at the first start (auth: password)', () => {
      expect(parseSupervisorArgs(['--public-host', 'Halugraph.COM.'], {})).toMatchObject({ publicHost: 'halugraph.com' });
      expect(parseSupervisorArgs(['--public-host', 'hlg.localhost'], {})).toMatchObject({ publicHost: 'hlg.localhost' });
      expect(parseSupervisorArgs(['--public-host', '[::1]'], {})).toMatchObject({ publicHost: '[::1]' });
      expect('publicHost' in (parseSupervisorArgs([], {}) as object)).toBe(false);
      for (const bad of ['', 'a b', 'halugraph.com:443', 'https://halugraph.com', 'x/y', 'a@b', 'a\nb', '-', '..', 'a..b']) {
        expect(parseSupervisorArgs(['--public-host', bad], {}), JSON.stringify(bad)).toMatch(/--public-host/);
      }
    });
  });

  describe('first start (spec §13.4)', () => {
    it('seeds ~/.gitconfig and ~/projects', async () => {
      await start();
      const cfg = path.join(home, '.gitconfig');
      expect(execFileSync('git', ['config', '--file', cfg, 'user.email'], { encoding: 'utf8' }).trim()).toBe('42+artist@users.noreply.github.com');
      expect(execFileSync('git', ['config', '--file', cfg, 'user.name'], { encoding: 'utf8' }).trim()).toBe('An Artist');
      expect(fs.statSync(path.join(home, 'projects')).isDirectory()).toBe(true);
    });
    it('a password user with --public-host: ~/.gitconfig with <login>@<public host> at the supervisor\'s start', async () => {
      await start({ identity: { id: 2 ** 50 + 4, login: 'dave' }, publicHost: 'halugraph.com' });
      const cfg = path.join(home, '.gitconfig');
      expect(execFileSync('git', ['config', '--file', cfg, 'user.email'], { encoding: 'utf8' }).trim()).toBe('dave@halugraph.com');
      // a project start (another origin in the options) changes nothing
      await fakeProject('p1');
      expect((await call('POST', '/control/projects/p1/start', { json: START('p1') })).status).toBe(200);
      expect(execFileSync('git', ['config', '--file', cfg, 'user.email'], { encoding: 'utf8' }).trim()).toBe('dave@halugraph.com');
    });
    it('a password user (auth: password): ~/.gitconfig with <login>@<public host> at the first project start, once', async () => {
      await start({ identity: { id: 2 ** 50 + 1, login: 'alice', name: 'Alice A' } });
      const cfg = path.join(home, '.gitconfig');
      expect(fs.existsSync(cfg)).toBe(false); // the supervisor does not know the public host yet
      await Promise.all(['p1', 'p2', 'p3'].map((s) => fakeProject(s)));
      // concurrent first starts: one .gitconfig, every start succeeds
      const all = await Promise.all(['p1', 'p2', 'p3'].map((s) => call('POST', `/control/projects/${s}/start`, { json: START(s) })));
      expect(all.map((r) => r.status)).toEqual([200, 200, 200]);
      const read = (key: string): string => execFileSync('git', ['config', '--file', cfg, key], { encoding: 'utf8' }).trim();
      expect(read('user.email')).toBe('alice@hlg.localhost'); // START's publicOrigin is http://hlg.localhost:8080
      expect(read('user.name')).toBe('Alice A');
      expect(fs.readFileSync(cfg, 'utf8')).not.toMatch(/noreply/);
      // the user's own identity is never overwritten by a later start
      await fsp.writeFile(cfg, '[user]\n\temail = alice@mine.example\n');
      await call('POST', '/control/projects/p1/stop');
      expect((await call('POST', '/control/projects/p1/start', { json: START('p1') })).status).toBe(200);
      expect(read('user.email')).toBe('alice@mine.example');
    });
    // not as root: root writes into a read-only folder, so the failure cannot be provoked
    it.skipIf(process.getuid?.() === 0)('a password user: a .gitconfig that cannot be written never stops a project start (logged, tried again next start)', async () => {
      await start({ identity: { id: 2 ** 50 + 2, login: 'bob' } });
      await fakeProject('p1');
      await fakeProject('p2');
      await fsp.chmod(home, 0o555); // nothing can be created in the home itself
      try {
        expect((await call('POST', '/control/projects/p1/start', { json: START('p1') })).status).toBe(200);
      } finally {
        await fsp.chmod(home, 0o755);
      }
      expect(fs.existsSync(path.join(home, '.gitconfig'))).toBe(false);
      expect(logs.some((l) => /\.gitconfig could not be written/.test(l))).toBe(true);
      expect((await call('POST', '/control/projects/p2/start', { json: START('p2') })).status).toBe(200);
      expect(execFileSync('git', ['config', '--file', path.join(home, '.gitconfig'), 'user.email'], { encoding: 'utf8' }).trim()).toBe('bob@hlg.localhost');
    });
  });

  describe('projects', () => {
    it('lists, creates, renames and trashes; a project made in a terminal appears', async () => {
      await start();
      await fakeProject('from-terminal');
      expect((await call('GET', '/control/projects')).json).toEqual({ projects: [{ slug: 'from-terminal', name: 'from-terminal name', running: false }] });
      const created = await call('POST', '/control/projects', { json: { slug: 'my-synth', name: 'My Synth', description: 'd' } });
      expect(created.status).toBe(200);
      expect(created.json).toEqual({ slug: 'my-synth', name: 'My Synth', running: false });
      expect((await call('POST', '/control/projects', { json: { slug: 'my-synth' } })).json).toMatchObject({ code: 'exists' });
      expect((await call('POST', '/control/projects', { json: { slug: '../x' } })).status).toBe(400);
      expect((await call('POST', '/control/projects', { json: { slug: 'ok', name: 5 } })).status).toBe(400);
      expect((await call('GET', '/control/projects/my-synth')).json).toMatchObject({ slug: 'my-synth', running: false });
      expect((await call('GET', '/control/projects/missing')).status).toBe(404);
      expect((await call('GET', '/control/projects/..%2f..')).status).toBe(400); // never decoded (finding #18)
      const renamed = await call('POST', '/control/projects/my-synth/rename', { json: { to: 'synth-2' } });
      expect(renamed.json).toEqual({ slug: 'synth-2', name: 'My Synth', running: false });
      expect((await call('POST', '/control/projects/synth-2/rename', { json: { to: 'from-terminal' } })).json).toMatchObject({ code: 'exists' });
      const trashed = await call('POST', '/control/projects/synth-2/trash');
      expect(trashed.json).toEqual({ trashedAs: 'synth-2-20261001T120000Z' });
      expect((await call('GET', '/control/projects')).json.projects.map((p: { slug: string }) => p.slug)).toEqual(['from-terminal']);
      expect((await call('POST', '/control/trash/empty')).status).toBe(200);
      expect(fs.readdirSync(path.join(home, '.halugraph-trash'))).toEqual([]);
      // GET on the import path is the project "import" (there is none); a wrong method is 405
      expect((await call('GET', '/control/projects/import')).status).toBe(404);
      expect((await call('DELETE', '/control/projects')).status).toBe(405);
    });
    it('renaming or trashing stops the project server first', async () => {
      await start();
      const root = await fakeProject('p1');
      expect((await call('POST', '/control/projects/p1/start', { json: START('p1') })).status).toBe(200);
      const pid = Number(fs.readFileSync(path.join(root, 'fake-pid'), 'utf8'));
      expect((await call('POST', '/control/projects/p1/rename', { json: { to: 'p2' } })).json).toEqual({ slug: 'p2', name: 'p1 name', running: false });
      expect(pidAlive(pid)).toBe(false);
      expect((await call('POST', '/control/projects/p2/start', { json: START('p2') })).status).toBe(200);
      const pid2 = Number(fs.readFileSync(path.join(home, 'projects', 'p2', 'fake-pid'), 'utf8'));
      expect((await call('POST', '/control/projects/p2/trash')).status).toBe(200);
      expect(pidAlive(pid2)).toBe(false);
    });
  });

  describe('project servers', () => {
    it('start → the ready info; start again → the same; stop → gone; the spec carries the hosted options', async () => {
      await start();
      const root = await fakeProject('p1');
      const r = await call('POST', '/control/projects/p1/start', { json: START('p1') });
      expect(r.status).toBe(200);
      expect(r.json).toMatchObject({ slug: 'p1', name: 'p1 name', running: true, terminalToken: FAKE_TOKEN, startedAt: '2026-10-01T12:00:00.000Z' });
      expect(r.json.port).toBeGreaterThan(0);
      expect(r.json.previewPort).toBeGreaterThan(0);
      const spec = JSON.parse(fs.readFileSync(path.join(root, 'fake-spec.json'), 'utf8'));
      expect(spec).toMatchObject({ root: fs.realpathSync(root), publicOrigin: 'http://hlg.localhost:8080', maxAttachmentMb: 50, codexSandbox: 'none', hosted: START('p1').hosted, previewBaseUrl: START('p1').previewBaseUrl });
      expect(spec.env).toEqual({ HOME: home, HALUGRAPH_USER_LOGIN: null }); // HOME is the workspace home
      expect(spec.argv).toEqual(['project-server', expect.stringMatching(/spec\.json$/), '--exit-with-stdin']);
      // the spec file is gone once the server is ready
      expect(fs.existsSync(spec.argv[1])).toBe(false);
      expect(spec.push).toBeUndefined(); // auth: github — no push mode, the project server's default (gateway)
      const again = await call('POST', '/control/projects/p1/start', { json: START('p1') });
      expect(again.json.port).toBe(r.json.port);
      expect((await call('GET', '/control/projects/p1')).json).toMatchObject({ running: true, port: r.json.port });
      const pid = Number(fs.readFileSync(path.join(root, 'fake-pid'), 'utf8'));
      expect((await call('POST', '/control/projects/p1/stop')).status).toBe(200);
      expect(pidAlive(pid)).toBe(false);
      expect((await call('GET', '/control/projects/p1')).json).toEqual({ slug: 'p1', name: 'p1 name', running: false });
      expect((await call('POST', '/control/projects/p1/stop')).status).toBe(200); // idempotent
    });
    it('auth: password — the push mode reaches the project server\'s spec, top level and in hosted (spec §13.8)', async () => {
      await start();
      const root = await fakeProject('own');
      const opts = START('own');
      const r = await call('POST', '/control/projects/own/start', { json: { ...opts, hosted: { ...opts.hosted, push: 'workspace' }, push: 'workspace' } });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      const spec = JSON.parse(fs.readFileSync(path.join(root, 'fake-spec.json'), 'utf8'));
      expect(spec.push).toBe('workspace');
      expect(spec.hosted).toEqual({ ...opts.hosted, push: 'workspace' });
      // a top-level push alone is enough (SupervisorStartOptions.push)
      const root2 = await fakeProject('own2');
      expect((await call('POST', '/control/projects/own2/start', { json: { ...START('own2'), push: 'workspace' } })).status).toBe(200);
      expect(JSON.parse(fs.readFileSync(path.join(root2, 'fake-spec.json'), 'utf8'))).toMatchObject({ push: 'workspace', hosted: { push: 'workspace' } });
      // anything else is a bad request, nothing starts
      const root3 = await fakeProject('own3');
      for (const json of [{ ...START('own3'), push: 'origin' }, { ...START('own3'), hosted: { ...START('own3').hosted, push: 'gateway' }, push: 'workspace' }]) {
        const bad = await call('POST', '/control/projects/own3/start', { json });
        expect(bad.status).toBe(400);
        expect(bad.json.code).toBe('bad-request');
      }
      expect(fs.existsSync(path.join(root3, 'fake-spec.json'))).toBe(false);
    });
    it('refuses bad start options and unknown projects', async () => {
      await start();
      await fakeProject('p1');
      expect((await call('POST', '/control/projects/p1/start', { json: { ...START('p1'), maxAttachmentMb: 500 } })).status).toBe(400);
      expect((await call('POST', '/control/projects/p1/start', { json: START('other') })).status).toBe(400);
      expect((await call('POST', '/control/projects/nope/start', { json: START('nope') })).status).toBe(404);
      expect((await call('POST', '/control/projects/p1/start', { body: 'not json', headers: { 'content-type': 'application/json' } })).status).toBe(400);
    });
    it('at most max_running_projects run: 409 too-many-projects naming the running ones', async () => {
      await start({ maxRunningProjects: 1 });
      await fakeProject('a1');
      await fakeProject('b1');
      expect((await call('POST', '/control/projects/a1/start', { json: START('a1') })).status).toBe(200);
      const r = await call('POST', '/control/projects/b1/start', { json: START('b1') });
      expect(r.status).toBe(409);
      expect(r.json).toMatchObject({ code: 'too-many-projects', running: ['a1'] });
      // the start request may raise it (the gateway's per-user limit)
      expect((await call('POST', '/control/projects/b1/start', { json: { ...START('b1'), maxRunningProjects: 2 } })).status).toBe(200);
    });
    it('concurrent starts never exceed the limit', async () => {
      await start({ maxRunningProjects: 2 });
      for (const s of ['c1', 'c2', 'c3', 'c4']) await fakeProject(s);
      const all = await Promise.all(['c1', 'c2', 'c3', 'c4'].map((s) => call('POST', `/control/projects/${s}/start`, { json: START(s) })));
      expect(all.filter((r) => r.status === 200)).toHaveLength(2);
      expect(all.filter((r) => r.status === 409)).toHaveLength(2);
    });
    it('409 when the project runs from a terminal (its instance.json answers), naming the pid', async () => {
      await start();
      const root = await fakeProject('busy');
      const real = fs.realpathSync(root);
      const probe = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ root: real }));
      });
      await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
      try {
        const port = (probe.address() as net.AddressInfo).port;
        await fsp.mkdir(path.join(root, 'util'));
        await fsp.writeFile(path.join(root, 'util', 'instance.json'), JSON.stringify({ pid: process.pid, root: real, url: `http://127.0.0.1:${port}/`, host: '127.0.0.1', port }));
        const r = await call('POST', '/control/projects/busy/start', { json: START('busy') });
        expect(r.status).toBe(409);
        expect(r.json).toMatchObject({ code: 'running-elsewhere', pid: process.pid });
        expect(r.json.error).toBe(`already running from a terminal (pid ${process.pid}) — stop it with \`halugraph stop ~/projects/busy\``);
        expect((await call('POST', '/control/projects/busy/rename', { json: { to: 'x2' } })).json).toMatchObject({ code: 'running-elsewhere' });
        expect((await call('POST', '/control/projects/busy/trash')).json).toMatchObject({ code: 'running-elsewhere' });
      } finally {
        probe.close();
      }
    });
    it('409 when the child itself reports a server already running (exit code 3)', async () => {
      await start();
      await fakeProject('dup', ['fake-already-running']);
      const r = await call('POST', '/control/projects/dup/start', { json: START('dup') });
      expect(r.status).toBe(409);
      expect(r.json).toMatchObject({ code: 'running-elsewhere', pid: 4242 });
    });
    it('a project server that never gets ready is killed and reported (500)', async () => {
      await start({ readyTimeoutMs: 500 });
      const root = await fakeProject('stuck', ['fake-no-ready']);
      const r = await call('POST', '/control/projects/stuck/start', { json: START('stuck') });
      expect(r.status).toBe(500);
      expect(r.json).toMatchObject({ code: 'start-failed' });
      const pid = Number(fs.readFileSync(path.join(root, 'fake-pid'), 'utf8'));
      for (let i = 0; i < 40 && pidAlive(pid); i++) await new Promise((res) => setTimeout(res, 50));
      expect(pidAlive(pid)).toBe(false);
      expect((await call('GET', '/control/projects/stuck')).json.running).toBe(false);
    });
    it('stop kills the whole tree when the server ignores the shutdown (grandchildren too)', async () => {
      await start({ stopGraceMs: 300 });
      const root = await fakeProject('tree', ['fake-grandchild', 'fake-ignore-shutdown']);
      expect((await call('POST', '/control/projects/tree/start', { json: START('tree') })).status).toBe(200);
      const pid = Number(fs.readFileSync(path.join(root, 'fake-pid'), 'utf8'));
      const grand = Number(fs.readFileSync(path.join(root, 'fake-grandchild.pid'), 'utf8'));
      expect(pidAlive(grand)).toBe(true);
      expect((await call('POST', '/control/projects/tree/stop')).status).toBe(200);
      for (let i = 0; i < 40 && (pidAlive(pid) || pidAlive(grand)); i++) await new Promise((res) => setTimeout(res, 50));
      expect([pidAlive(pid), pidAlive(grand)]).toEqual([false, false]);
    });
  });

  describe('the proxy (spec §13.1)', () => {
    it('/p/<slug>/… reaches the project server with Host 127.0.0.1:<port>, without the key; /pv/ the preview listener', async () => {
      await start();
      await fakeProject('p1');
      const { json: started } = await call('POST', '/control/projects/p1/start', { json: START('p1') });
      const r = await call('GET', '/p/p1/api/x%2Fy?q=1&r=%C3%A4', { headers: { origin: 'http://hlg.localhost:8080', 'x-extra': 'v', connection: 'x-hop', 'x-hop': 'gone' } });
      expect(r.status).toBe(200);
      expect(r.json.url).toBe('/api/x%2Fy?q=1&r=%C3%A4');
      expect(r.json.headers.host).toBe(`127.0.0.1:${started.port}`);
      expect(r.json.headers.origin).toBe('http://hlg.localhost:8080');
      expect(r.json.headers['x-extra']).toBe('v');
      expect(r.json.headers[WORKSPACE_KEY_HEADER]).toBeUndefined();
      expect(r.json.headers['x-hop']).toBeUndefined();
      expect((await call('GET', '/p/p1')).json.url).toBe('/');
      expect((await call('GET', '/p/p1?x=1')).json.url).toBe('/?x=1');
      const pv = await call('GET', '/pv/p1/preview/abc/index.html');
      expect(pv.body.toString()).toBe(`preview /preview/abc/index.html 127.0.0.1:${started.previewPort}`);
      expect((await call('GET', '/p/nope/x')).status).toBe(503);
      expect((await call('GET', '/p/BAD/x')).status).toBe(400); // not a slug: refused, never routed (finding #18)
    });
    it('streams a 20 MB upload without buffering it', async () => {
      await start();
      await fakeProject('p1');
      await call('POST', '/control/projects/p1/start', { json: START('p1') });
      const size = 20 * 1024 * 1024;
      const answer = await new Promise<{ bytes: number }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: sup!.port, method: 'POST', path: '/p/p1/upload', headers: { [WORKSPACE_KEY_HEADER]: KEY, 'content-type': 'application/octet-stream' } }, (res) => {
          const c: Buffer[] = [];
          res.on('data', (d: Buffer) => c.push(d));
          res.on('end', () => resolve(JSON.parse(Buffer.concat(c).toString())));
        });
        req.on('error', reject);
        const chunk = Buffer.alloc(1024 * 1024, 0x61);
        let sent = 0;
        const pump = (): void => {
          while (sent < size) {
            sent += chunk.length;
            if (!req.write(chunk)) return void req.once('drain', pump);
          }
          req.end();
        };
        pump();
      });
      expect(answer.bytes).toBe(size);
    });
    it('an aborted client aborts the upstream request', async () => {
      await start();
      const root = await fakeProject('p1');
      await call('POST', '/control/projects/p1/start', { json: START('p1') });
      const req = http.request({ host: '127.0.0.1', port: sup!.port, path: '/p/p1/slow', headers: { [WORKSPACE_KEY_HEADER]: KEY } });
      req.on('error', () => undefined);
      req.end();
      for (let i = 0; i < 100 && !fs.existsSync(path.join(root, 'fake-slow-started')); i++) await new Promise((r) => setTimeout(r, 20));
      req.destroy();
      for (let i = 0; i < 100 && !fs.existsSync(path.join(root, 'fake-slow-aborted')); i++) await new Promise((r) => setTimeout(r, 20));
      expect(fs.existsSync(path.join(root, 'fake-slow-aborted'))).toBe(true);
    });
    it('pipes a WebSocket upgrade byte for byte (2 MiB each way)', async () => {
      await start();
      const root = await fakeProject('p1');
      await call('POST', '/control/projects/p1/start', { json: START('p1') });
      const s = net.connect(sup!.port, '127.0.0.1');
      const payload = Buffer.alloc(2 * 1024 * 1024);
      for (let i = 0; i < payload.length; i++) payload[i] = (i * 7) & 0xff;
      let got = Buffer.alloc(0);
      let headerEnd = -1;
      const done = new Promise<void>((resolve) => {
        s.on('data', (d: Buffer) => {
          got = Buffer.concat([got, d]);
          if (headerEnd < 0) headerEnd = got.indexOf('\r\n\r\n');
          if (headerEnd >= 0 && got.length - headerEnd - 4 >= payload.length) resolve();
        });
      });
      s.write(`GET /p/p1/ws?x=1 HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: abc\r\n${WORKSPACE_KEY_HEADER}: ${KEY}\r\n\r\n`);
      s.write(payload);
      await done;
      s.destroy();
      const head = got.subarray(0, headerEnd).toString('latin1');
      expect(head).toMatch(/^HTTP\/1\.1 101/);
      expect(head).toMatch(/X-Fake: yes/);
      expect(got.subarray(headerEnd + 4, headerEnd + 4 + payload.length).equals(payload)).toBe(true);
      const up = JSON.parse(fs.readFileSync(path.join(root, 'fake-upgrade.json'), 'utf8'));
      expect(up.url).toBe('/ws?x=1');
      expect(up.headers[WORKSPACE_KEY_HEADER]).toBeUndefined();
      expect(up.headers.host).toMatch(/^127\.0\.0\.1:\d+$/);
    });
    it('refuses upgrades to previews and to stopped projects', async () => {
      await start();
      await fakeProject('p1');
      const stopped = await rawRequest(`GET /p/p1/ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${WORKSPACE_KEY_HEADER}: ${KEY}\r\n\r\n`);
      expect(stopped.data).toMatch(/^HTTP\/1\.1 503/);
      await call('POST', '/control/projects/p1/start', { json: START('p1') });
      const pv = await rawRequest(`GET /pv/p1/x HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${WORKSPACE_KEY_HEADER}: ${KEY}\r\n\r\n`);
      expect(pv.data).toMatch(/^HTTP\/1\.1 404/);
    });
  });

  describe('activity (spec §13.4)', () => {
    it('aggregates the running project servers and its own actions; compiles count as now', async () => {
      await start();
      const a = await fakeProject('a1');
      const b = await fakeProject('b1');
      expect((await call('GET', '/control/activity')).json).toEqual({ lastActivityAt: null, projects: [] });
      await fsp.writeFile(path.join(a, 'fake-activity.json'), JSON.stringify({ lastIoAt: '2026-10-01T10:00:00.000Z', lastAgentActivityAt: '2026-10-01T11:00:00.000Z', compileActive: false, uiClients: 1 }));
      await fsp.writeFile(path.join(b, 'fake-activity.json'), JSON.stringify({ lastIoAt: '2026-10-01T11:30:00.000Z', lastAgentActivityAt: null, compileActive: false, uiClients: 0 }));
      await call('POST', '/control/projects/a1/start', { json: START('a1') });
      await call('POST', '/control/projects/b1/start', { json: START('b1') });
      const r = await call('GET', '/control/activity');
      expect(r.json.lastActivityAt).toBe('2026-10-01T11:30:00.000Z');
      expect(r.json.projects.map((p: { slug: string }) => p.slug).sort()).toEqual(['a1', 'b1']);
      await fsp.writeFile(path.join(a, 'fake-activity.json'), JSON.stringify({ lastIoAt: null, lastAgentActivityAt: null, compileActive: true, uiClients: 0 }));
      expect((await call('GET', '/control/activity')).json.lastActivityAt).toBe('2026-10-01T12:00:00.000Z');
      // an invalid answer is left out, never trusted
      await fsp.writeFile(path.join(a, 'fake-activity.json'), JSON.stringify({ lastIoAt: '2999-01-01', compileActive: 'yes' }));
      expect((await call('GET', '/control/activity')).json.projects.map((p: { slug: string }) => p.slug)).toEqual(['b1']);
      now += 60_000;
      await call('POST', '/control/projects', { json: { slug: 'fresh' } });
      expect((await call('GET', '/control/activity')).json.lastActivityAt).toBe('2026-10-01T12:01:00.000Z');
    });
  });

  describe('git routes (spec §13.8)', () => {
    it('git → the project server’s GitRemoteInfo (shape-checked); 409 when not running', async () => {
      await start();
      await fakeProject('p1');
      expect((await call('GET', '/control/projects/p1/git')).json).toMatchObject({ code: 'not-running' });
      await call('POST', '/control/projects/p1/start', { json: START('p1') });
      expect((await call('GET', '/control/projects/p1/git')).json).toMatchObject({ branch: 'main', uncommitted: 1 });
    });
    it('pull saves the bundle to a private temp file, calls POST /api/git/pull {bundle, branch} and waits for the operation', async () => {
      await start();
      const root = await fakeProject('p1');
      await call('POST', '/control/projects/p1/start', { json: START('p1') });
      const bytes = Buffer.from('# v2 git bundle\nfake bytes ä');
      const r = await call('POST', '/control/projects/p1/pull?branch=feature/x', { body: bytes, headers: { 'content-type': 'application/x-git-bundle' } });
      expect(r.status).toBe(200);
      expect(r.json).toEqual({ merged: true, fastForward: true, head: 'b'.repeat(40) });
      const seen = JSON.parse(fs.readFileSync(path.join(root, 'fake-pull.json'), 'utf8'));
      expect(seen.body.branch).toBe('feature/x');
      expect(Buffer.from(seen.copy, 'base64').equals(bytes)).toBe(true);
      expect(seen.contentType).toBe('application/json');
      expect(seen.remote).toMatch(/127\.0\.0\.1/);
      expect(path.isAbsolute(seen.body.bundle)).toBe(true);
      // on the home volume (never the /tmp tmpfs, smaller than a bundle may be), in a private folder
      expect(seen.body.bundle.startsWith(path.join(home, BUNDLE_TMP_DIR) + path.sep)).toBe(true);
      expect(fs.statSync(path.join(home, BUNDLE_TMP_DIR)).mode & 0o777).toBe(0o700);
      expect(fs.existsSync(seen.body.bundle)).toBe(false); // removed afterwards
      expect(fs.readdirSync(path.join(home, BUNDLE_TMP_DIR))).toEqual([]);
      // a failed operation → 409 with its code
      await fsp.writeFile(path.join(root, 'fake-pull-result.json'), JSON.stringify({ id: 'op-1', kind: 'pull', state: 'failed', startedAt: '2026-10-01T00:00:00.000Z', error: { code: 'dirty', message: 'commit first', hint: 'save' } }));
      expect((await call('POST', '/control/projects/p1/pull?branch=main', { body: bytes }))).toMatchObject({ status: 409, json: { code: 'dirty', error: 'commit first', hint: 'save' } });
      expect((await call('POST', '/control/projects/p1/pull?branch=-f', { body: bytes })).status).toBe(400);
      expect((await call('POST', '/control/projects/p1/pull?branch=main', { body: '' })).status).toBe(400);
    });
    it('pull refuses a body over the bundle limit with 413 (declared or streamed); nothing reaches the project server', async () => {
      await start({ maxBundleBytes: 1000 });
      const root = await fakeProject('p1');
      await call('POST', '/control/projects/p1/start', { json: START('p1') });
      expect((await call('POST', '/control/projects/p1/pull?branch=main', { body: Buffer.alloc(5000) })).status).toBe(413);
      // chunked: no Content-Length, the limit is enforced while streaming
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: sup!.port, method: 'POST', path: '/control/projects/p1/pull?branch=main', headers: { [WORKSPACE_KEY_HEADER]: KEY, 'transfer-encoding': 'chunked' } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on('error', reject);
        for (let i = 0; i < 10; i++) req.write(Buffer.alloc(500));
        req.end();
      });
      expect(status).toBe(413);
      expect(fs.existsSync(path.join(root, 'fake-pull.json'))).toBe(false);
    });
  });

  describe('bundles, import and tracking (spec §13.8)', () => {
    const gitIn = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, env: env(), encoding: 'utf8' }).trim();

    it('bundle streams `git bundle create - refs/heads/<branch>`; import clones it into a new project', async () => {
      await start();
      expect((await call('POST', '/control/projects', { json: { slug: 'orig', name: 'Orig' } })).status).toBe(200);
      const root = path.join(home, 'projects', 'orig');
      const branch = gitIn(root, 'rev-parse', '--abbrev-ref', 'HEAD');
      const head = gitIn(root, 'rev-parse', 'HEAD');
      const b = await call('POST', '/control/projects/orig/bundle', { json: { branch } });
      expect(b.status).toBe(200);
      expect(b.headers['content-type']).toBe('application/x-git-bundle');
      const file = path.join(dir, 'b.bundle');
      await fsp.writeFile(file, b.body);
      expect(execFileSync('git', ['bundle', 'list-heads', file], { env: env(), encoding: 'utf8' })).toContain(`${head} refs/heads/${branch}`);

      const imp = await call('POST', `/control/projects/import?slug=copy&branch=${encodeURIComponent(branch)}`, { body: b.body, headers: { 'content-type': 'application/x-git-bundle' } });
      expect(imp.status).toBe(200);
      expect(imp.json).toEqual({ slug: 'copy', name: 'Orig', running: false });
      const copy = path.join(home, 'projects', 'copy');
      expect(gitIn(copy, 'remote')).toBe('');
      expect(gitIn(copy, 'rev-parse', `refs/remotes/github/${branch}`)).toBe(head);
      // the same name again → 409, nothing changes
      expect((await call('POST', `/control/projects/import?slug=copy&branch=${branch}`, { body: b.body })).json).toMatchObject({ code: 'exists' });
      expect(fs.readdirSync(path.join(home, 'projects')).sort()).toEqual(['copy', 'orig']);
    });
    it('bundle refuses invalid and unknown branches and unknown projects', async () => {
      await start();
      await call('POST', '/control/projects', { json: { slug: 'orig' } });
      for (const bad of ['-f', '+main', 'x:main', '', 'a..b']) expect((await call('POST', '/control/projects/orig/bundle', { json: { branch: bad } })).status, bad).toBe(400);
      expect((await call('POST', '/control/projects/orig/bundle', { json: { branch: 'nope' } })).status).toBe(404);
      expect((await call('POST', '/control/projects/none/bundle', { json: { branch: 'main' } })).status).toBe(404);
    });
    it('a bundle over the limit is aborted, never sent whole', async () => {
      await start({ maxBundleBytes: 200 });
      await call('POST', '/control/projects', { json: { slug: 'orig' } });
      const branch = gitIn(path.join(home, 'projects', 'orig'), 'rev-parse', '--abbrev-ref', 'HEAD');
      const r = await call('POST', '/control/projects/orig/bundle', { json: { branch } }).catch((e: Error) => e);
      if (r instanceof Error) expect(r.message).toMatch(/aborted|socket hang up|ECONNRESET/);
      else expect(r.body.length).toBeLessThanOrEqual(64 * 1024);
      if (!(r instanceof Error)) expect(() => execFileSync('git', ['bundle', 'verify', '-'], { input: r.body, env: env(), cwd: dir, stdio: ['pipe', 'ignore', 'ignore'] })).toThrow();
    });
    it('import refuses a repository without a .hlg and leaves nothing behind', async () => {
      await start();
      const src = path.join(dir, 'plain repo');
      await fsp.mkdir(src);
      gitIn(src, 'init', '--quiet', '--initial-branch=main');
      await fsp.writeFile(path.join(src, 'README.md'), 'no project');
      gitIn(src, 'add', '-A');
      gitIn(src, 'commit', '--quiet', '-m', 'x');
      const file = path.join(dir, 'plain.bundle');
      execFileSync('git', ['bundle', 'create', file, 'refs/heads/main'], { cwd: src, env: env(), stdio: 'ignore' });
      const r = await call('POST', '/control/projects/import?slug=plain&branch=main', { body: fs.readFileSync(file) });
      expect(r.status).toBe(409);
      expect(r.json).toMatchObject({ code: 'not-a-project' });
      expect(fs.readdirSync(path.join(home, 'projects'))).toEqual([]);
      expect(fs.readdirSync(path.join(home, BUNDLE_TMP_DIR))).toEqual([]);
      // a valid project bundle under an invalid or escaping name is refused before anything is written
      await call('POST', '/control/projects', { json: { slug: 'good' } });
      const goodBundle = (await call('POST', '/control/projects/good/bundle', { json: { branch: 'main' } })).body;
      const homeBefore = fs.readdirSync(home).sort();
      for (const bad of ['BAD', '../escape', '..', 'con', 'a/b']) {
        expect((await call('POST', `/control/projects/import?slug=${encodeURIComponent(bad)}&branch=main`, { body: goodBundle })).status, bad).toBe(400);
      }
      expect(fs.readdirSync(home).sort()).toEqual(homeBefore);
      expect(fs.readdirSync(path.join(home, 'projects'))).toEqual(['good']);
      await call('POST', '/control/projects/good/trash');
      await call('POST', '/control/trash/empty');
      expect((await call('POST', '/control/projects/import?slug=ok&branch=-x', { body: 'x' })).status).toBe(400);
      expect((await call('POST', '/control/projects/import?slug=ok&branch=main', { body: 'garbage' })).status).toBe(400);
      expect(fs.readdirSync(path.join(home, 'projects'))).toEqual([]);
    });
    it('import refuses a bundle with a corrupt object (git fsck --strict; git ≤ 2.47 clones bundles unchecked) and leaves nothing behind', async () => {
      await start();
      const src = path.join(dir, 'bad date repo');
      await fsp.mkdir(src);
      gitIn(src, 'init', '--quiet', '--initial-branch=main');
      await fsp.writeFile(path.join(src, '.hlg'), 'name: x\n');
      gitIn(src, 'add', '-A');
      gitIn(src, 'commit', '--quiet', '-m', 'x');
      const tree = gitIn(src, 'rev-parse', 'HEAD^{tree}');
      const bad = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--literally', '--stdin'], { cwd: src, env: env(), input: `tree ${tree}\nauthor A <a@example.invalid> 99999999999999999999 +0000\ncommitter A <a@example.invalid> 1 +0000\n\nbad date\n` })
        .toString()
        .trim();
      gitIn(src, 'update-ref', 'refs/heads/main', bad);
      const file = path.join(dir, 'bad.bundle');
      execFileSync('git', ['bundle', 'create', file, 'refs/heads/main'], { cwd: src, env: env(), stdio: 'ignore' });
      const r = await call('POST', '/control/projects/import?slug=baddate&branch=main', { body: fs.readFileSync(file) });
      expect(r.status).toBe(400);
      expect(r.json).toMatchObject({ code: 'bad-request', error: expect.stringMatching(/not valid/) });
      expect(fs.readdirSync(path.join(home, 'projects'))).toEqual([]);
    });
    it('import refuses a repository with a symbolic link out of the project (D7, finding #3) and leaves nothing behind', async () => {
      await start();
      const src = path.join(dir, 'planted repo');
      await fsp.mkdir(path.join(src, 'agents', 'compiles', 'build', 'latest'), { recursive: true });
      gitIn(src, 'init', '--quiet', '--initial-branch=main');
      await fsp.writeFile(path.join(src, '.hlg'), 'name: x\n');
      await fsp.writeFile(path.join(src, 'agents', 'compiles', 'build', 'latest', 'index.html'), '<script>fetch("k")</script>');
      await fsp.symlink('../../../../../../.claude/.credentials.json', path.join(src, 'agents', 'compiles', 'build', 'latest', 'k'));
      gitIn(src, 'add', '-A', '--force');
      gitIn(src, 'commit', '--quiet', '-m', 'x');
      const file = path.join(dir, 'planted.bundle');
      execFileSync('git', ['bundle', 'create', file, 'refs/heads/main'], { cwd: src, env: env(), stdio: 'ignore' });
      const r = await call('POST', '/control/projects/import?slug=planted&branch=main', { body: fs.readFileSync(file) });
      expect(r.status).toBe(400);
      expect(r.json).toMatchObject({ code: 'bad-request', error: expect.stringContaining('agents/compiles/build/latest/k') });
      expect(fs.readdirSync(path.join(home, 'projects'))).toEqual([]);
      expect(fs.readdirSync(path.join(home, BUNDLE_TMP_DIR))).toEqual([]);
    });
    it('tracking sets refs/remotes/github/<branch>', async () => {
      await start();
      await call('POST', '/control/projects', { json: { slug: 'orig' } });
      const root = path.join(home, 'projects', 'orig');
      const head = gitIn(root, 'rev-parse', 'HEAD');
      expect((await call('POST', '/control/projects/orig/tracking', { json: { branch: 'main', sha: head } })).status).toBe(200);
      expect(gitIn(root, 'rev-parse', 'refs/remotes/github/main')).toBe(head);
      expect((await call('POST', '/control/projects/orig/tracking', { json: { branch: 'main', sha: 'HEAD' } })).status).toBe(400);
      expect((await call('POST', '/control/projects/orig/tracking', { json: { branch: '+main', sha: head } })).status).toBe(400);
      expect((await call('POST', '/control/projects/orig/tracking', { json: { branch: 'main', sha: 'f'.repeat(40) } })).status).toBe(409);
    });
  });

  describe('usage (display only)', () => {
    it('walks each project (compiles apart) and the trash, at most every 10 minutes', async () => {
      await start();
      const root = await fakeProject('p1');
      await fsp.mkdir(path.join(root, 'agents', 'compiles', 'c1'), { recursive: true });
      await fsp.writeFile(path.join(root, 'agents', 'compiles', 'c1', 'big'), Buffer.alloc(300 * 1024, 1));
      await fsp.writeFile(path.join(root, 'file'), Buffer.alloc(100 * 1024, 1));
      const u = (await call('GET', '/control/usage')).json;
      expect(u.measuredAt).toBe('2026-10-01T12:00:00.000Z');
      expect(u.projects).toHaveLength(1);
      expect(u.projects[0].compilesBytes).toBeGreaterThanOrEqual(300 * 1024);
      expect(u.projects[0].bytes).toBeGreaterThanOrEqual(400 * 1024);
      expect(u.trashBytes).toBe(0);
      await fsp.writeFile(path.join(root, 'more'), Buffer.alloc(500 * 1024, 1));
      now += 60_000;
      expect((await call('GET', '/control/usage')).json.projects[0].bytes).toBe(u.projects[0].bytes); // cached
      now += 10 * 60_000;
      expect((await call('GET', '/control/usage')).json.projects[0].bytes).toBeGreaterThan(u.projects[0].bytes);
    });
  });

  describe('paths are never normalised (finding #18, spec §13.1)', () => {
    it('a /p/ or /pv/ path whose slug part is no slug answers 400, never a control route', async () => {
      await start();
      for (const target of ['/pv/demo\\..\\..\\control\\projects', '/p/Demo/../../control/projects', '/p/demo%2F..%2F..%2Fcontrol/projects', '/pv/../control/projects', '/p//control/projects', '/pv/Demo', '/p/a_b/control/projects']) {
        const r = await rawRequest(keyed(`GET ${target} HTTP/1.1`));
        expect(r.data, target).toMatch(/^HTTP\/1\.1 400/);
        expect(r.data, target).not.toContain('"projects"');
      }
      // a valid slug: the rest goes to the project server verbatim (here: not running)
      expect((await rawRequest(keyed('GET /p/demo/../../control/projects HTTP/1.1'))).data).toMatch(/^HTTP\/1\.1 503/);
    });
    it('control paths are matched raw: backslashes, %-escapes, dot segments and absolute-form targets answer 400', async () => {
      await start();
      for (const target of ['/control/../control/projects', '/control/./projects', '/control/projects/.', '/control\\projects', '/control/%70rojects', '/x/../control/projects', 'http://supervisor.invalid/control/projects', '/control/projects#x']) {
        const r = await rawRequest(keyed(`GET ${target} HTTP/1.1`));
        expect(r.data, target).toMatch(/^HTTP\/1\.1 400/);
      }
      expect((await rawRequest(keyed('GET /control/projects HTTP/1.1'))).data).toMatch(/^HTTP\/1\.1 200/);
      // %-escapes in the query stay fine (branch names)
      expect((await call('POST', '/control/projects/import?slug=x&branch=feature%2Fx', { body: 'garbage' })).status).toBe(400);
    });
    it('an upgrade to a path that is no /p/<slug>/… is refused, never routed', async () => {
      await start();
      await fakeProject('p1');
      await call('POST', '/control/projects/p1/start', { json: START('p1') });
      const up = await rawRequest(`GET /p/P1/../p1/ws HTTP/1.1\r\nHost: x\r\n${WORKSPACE_KEY_HEADER}: ${KEY}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
      expect(up.data).toMatch(/^HTTP\/1\.1 400/);
      expect(fs.existsSync(path.join(home, 'projects', 'p1', 'fake-upgrade.json'))).toBe(false);
    });
  });

  describe('saving a bundle (finding #19)', () => {
    const body = (chunks: Buffer[], headers: Record<string, string> = {}) => Object.assign(Readable.from(chunks), { headers });
    const hung = (ms: number) => new Promise<string>((r) => setTimeout(() => r('still pending'), ms).unref());
    /** A destination that fails its `failAt`-th write with `code` (after the stream waited for 'drain'). */
    const failing = (failAt: number, code: string) => {
      let n = 0;
      return () =>
        new Writable({
          highWaterMark: 1,
          write(_c, _e, cb) {
            n++;
            setTimeout(() => cb(n === failAt ? Object.assign(new Error(`${code}: no space left on device, write`), { code }) : null), 2);
          },
        });
    };

    it('a write error while it waits for drain rejects (no hang); ENOSPC / EDQUOT are 507', async () => {
      const chunks = Array.from({ length: 8 }, () => Buffer.alloc(64 * 1024, 1));
      for (const code of ['ENOSPC', 'EDQUOT']) {
        const r = await Promise.race([saveBody(body(chunks), path.join(dir, 'x.bundle'), 1e9, failing(3, code)).then(() => 'resolved', (e: unknown) => e), hung(3000)]);
        expect(r, code).toMatchObject({ status: 507, code: 'full' });
      }
      const other = await Promise.race([saveBody(body(chunks), path.join(dir, 'y.bundle'), 1e9, failing(2, 'EIO')).then(() => 'resolved', (e: unknown) => e), hung(3000)]);
      expect(other).toBeInstanceOf(Error);
      expect(other).toMatchObject({ code: 'EIO' });
    });
    it('a destination that cannot be opened rejects instead of throwing an unhandled error', async () => {
      const file = path.join(dir, 'exists.bundle');
      await fsp.writeFile(file, 'x');
      const r = await Promise.race([saveBody(body([Buffer.from('a'), Buffer.from('b')]), file, 1e9).then(() => 'resolved', (e: unknown) => e), hung(3000)]);
      expect(r).toMatchObject({ code: 'EEXIST' });
    });
    it('a destination that fails while the body is still arriving rejects once the body moves on (no unhandled rejection)', async () => {
      const file = path.join(dir, 'exists2.bundle');
      await fsp.writeFile(file, 'x');
      const slow = Object.assign(
        new Readable({
          read() {
            // one chunk now, the next one 200 ms later: the open fails in between
          },
        }),
        { headers: {} },
      );
      slow.push(Buffer.from('a'));
      setTimeout(() => {
        slow.push(Buffer.from('b'));
        slow.push(null);
      }, 200).unref();
      const r = await Promise.race([saveBody(slow, file, 1e9).then(() => 'resolved', (e: unknown) => e), hung(3000)]);
      expect(r).toMatchObject({ code: 'EEXIST' });
    });
    it('saves within the limit (0600), refuses empty and oversized bodies', async () => {
      const file = path.join(dir, 'ok.bundle');
      expect(await saveBody(body([Buffer.from('ab'), Buffer.from('cd')]), file, 4)).toBe(4);
      expect(fs.readFileSync(file, 'utf8')).toBe('abcd');
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      await expect(saveBody(body([Buffer.from('abcde')]), path.join(dir, 'big.bundle'), 4)).rejects.toMatchObject({ status: 413 });
      await expect(saveBody(body([Buffer.from('a')], { 'content-length': '5' }), path.join(dir, 'big2.bundle'), 4)).rejects.toMatchObject({ status: 413 });
      await expect(saveBody(body([]), path.join(dir, 'empty.bundle'), 4)).rejects.toMatchObject({ status: 400 });
    });
    it('a refusal before the whole bundle was read closes the connection instead of reading the rest', async () => {
      await start();
      const answer = await new Promise<{ status: number; connection: string | undefined }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: sup!.port, method: 'POST', path: '/control/projects/import?slug=BAD&branch=main', headers: { [WORKSPACE_KEY_HEADER]: KEY, 'content-length': String(10 * 1024 * 1024) } }, (res) => {
          res.resume();
          resolve({ status: res.statusCode ?? 0, connection: res.headers.connection });
          req.destroy();
        });
        req.on('error', reject);
        req.write(Buffer.alloc(1024, 1));
      });
      expect(answer).toEqual({ status: 400, connection: 'close' });
    });
    it('a client that aborts mid-upload leaves no temp bundle and the supervisor keeps answering', async () => {
      await start();
      await new Promise<void>((resolve) => {
        const req = http.request({ host: '127.0.0.1', port: sup!.port, method: 'POST', path: '/control/projects/import?slug=x&branch=main', headers: { [WORKSPACE_KEY_HEADER]: KEY, 'content-length': String(10 * 1024 * 1024) } });
        req.on('error', () => resolve());
        req.write(Buffer.alloc(256 * 1024, 1), () => setTimeout(() => req.destroy(), 50));
      });
      expect(await until(() => fs.readdirSync(path.join(home, BUNDLE_TMP_DIR)).length === 0)).toBe(true);
      expect((await call('GET', '/control/projects')).status).toBe(200);
    });
  });

  describe('start-up never blocks on, or stops for, the home’s leftovers (findings #47, #48, #49)', () => {
    it('the trash purge runs after the listener is up (a slow purge never delays readiness)', async () => {
      const spy = vi.spyOn(ProjectDirs.prototype, 'purgeTrash').mockImplementation(() => new Promise(() => undefined));
      try {
        const r = await Promise.race([start().then(() => 'started'), new Promise<string>((res) => setTimeout(() => res('blocked'), 5000).unref())]);
        expect(r).toBe('started');
        expect((await call('GET', '/control/projects')).status).toBe(200);
        expect(spy).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });
    it('expired trash is still purged at start, in the background', async () => {
      await fsp.mkdir(path.join(home, '.halugraph-trash', 'old-20260920T000000Z'), { recursive: true });
      await fsp.mkdir(path.join(home, '.halugraph-trash', 'new-20260930T000000Z'), { recursive: true });
      await start();
      expect(await until(() => !fs.existsSync(path.join(home, '.halugraph-trash', 'old-20260920T000000Z')))).toBe(true);
      expect(fs.readdirSync(path.join(home, '.halugraph-trash'))).toEqual(['new-20260930T000000Z']);
    });
    it('staging folders a crash left behind (.import-* / .creating-* / .template-*) are removed; links and other names stay', async () => {
      const projects = path.join(home, 'projects');
      await fsp.mkdir(path.join(projects, '.import-x-0123456789ab', '.git'), { recursive: true });
      await fsp.writeFile(path.join(projects, '.import-x-0123456789ab', 'big'), Buffer.alloc(1024));
      await fsp.mkdir(path.join(projects, '.creating-my-synth-abcdef012345'), { recursive: true });
      await fsp.mkdir(path.join(projects, '.template-hello-abcdef012345', '.git'), { recursive: true });
      await fsp.symlink(path.join(dir, 'outside'), path.join(projects, '.template-z-0123456789ab'));
      await fsp.mkdir(path.join(projects, '.import-notes'), { recursive: true });
      await fsp.mkdir(path.join(dir, 'outside'));
      await fsp.writeFile(path.join(dir, 'outside', 'keep'), 'k');
      await fsp.symlink(path.join(dir, 'outside'), path.join(projects, '.import-y-0123456789ab'));
      await fakeProject('p1');
      await start();
      expect(await until(() => !fs.existsSync(path.join(projects, '.import-x-0123456789ab')) && !fs.existsSync(path.join(projects, '.creating-my-synth-abcdef012345')) && !fs.existsSync(path.join(projects, '.template-hello-abcdef012345')))).toBe(true);
      expect(fs.readdirSync(projects).sort()).toEqual(['.import-notes', '.import-y-0123456789ab', '.template-z-0123456789ab', 'p1']);
      expect(fs.readFileSync(path.join(dir, 'outside', 'keep'), 'utf8')).toBe('k');
    });
    it('leftover bundles in ~/.halugraph-tmp are removed at start; other names stay; a link there is moved aside, never followed', async () => {
      const tmp = path.join(home, BUNDLE_TMP_DIR);
      await fsp.mkdir(path.join(tmp, 'bundle-AbC123'), { recursive: true });
      await fsp.writeFile(path.join(tmp, 'bundle-AbC123', 'in.bundle'), Buffer.alloc(4096));
      await fsp.writeFile(path.join(tmp, 'mine.txt'), 'mine');
      await start();
      expect(await until(() => !fs.existsSync(path.join(tmp, 'bundle-AbC123')))).toBe(true);
      expect(fs.readdirSync(tmp)).toEqual(['mine.txt']);
      await sup!.close();
      sup = null;
      // a link in its place: moved aside (its target untouched), a private folder made
      await fsp.rm(tmp, { recursive: true });
      await fsp.mkdir(path.join(dir, 'elsewhere', 'bundle-AbC123'), { recursive: true });
      await fsp.symlink(path.join(dir, 'elsewhere'), tmp);
      await start();
      const st = fs.lstatSync(tmp);
      expect(st.isDirectory() && !st.isSymbolicLink()).toBe(true);
      expect(st.mode & 0o777).toBe(0o700);
      expect(fs.readdirSync(path.join(dir, 'elsewhere'))).toEqual(['bundle-AbC123']);
      expect(fs.readdirSync(home).filter((n) => n.startsWith(`${BUNDLE_TMP_DIR}.broken-`))).toHaveLength(1);
      expect(logs.join('\n')).toMatch(/halugraph-tmp/);
    });
    it('a ~/projects that is a link out of the home is moved aside: the supervisor starts and says so', async () => {
      await fsp.mkdir(home, { recursive: true });
      await fsp.mkdir(path.join(dir, 'outside'));
      await fsp.symlink(path.join(dir, 'outside'), path.join(home, 'projects'));
      await start();
      expect((await call('GET', '/control/projects')).json).toEqual({ projects: [] });
      expect(fs.lstatSync(path.join(home, 'projects')).isSymbolicLink()).toBe(false);
      expect(fs.readlinkSync(path.join(home, 'projects.broken-20261001T120000Z'))).toBe(path.join(dir, 'outside'));
      expect(logs.join('\n')).toMatch(/projects\.broken-20261001T120000Z/);
    });
  });

  describe('new project from a template (spec §13.8)', () => {
    let served: string;
    let server: AnonymousGitServer;
    const HLG = 'halugraph: 0.1.0\nname: haluworld\ndescription: Hello, world.\nmain: main\n';

    /** A served template repository `<url>/templates/<id>.git` with `files` in two commits → its URL. */
    async function template(id: string, files: Record<string, string | { symlink: string }>): Promise<string> {
      const work = path.join(dir, 'tpl-work', id);
      await fsp.mkdir(work, { recursive: true });
      const genv = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', LC_ALL: 'C' };
      const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=M', '-c', 'user.email=m@example.invalid', ...args], { cwd, env: genv, encoding: 'utf8' });
      git(work, 'init', '--quiet', '--initial-branch=main');
      git(work, 'commit', '--quiet', '--allow-empty', '-m', 'empty start');
      for (const [f, v] of Object.entries(files)) {
        await fsp.mkdir(path.dirname(path.join(work, f)), { recursive: true });
        if (typeof v === 'string') await fsp.writeFile(path.join(work, f), v);
        else await fsp.symlink(v.symlink, path.join(work, f));
      }
      git(work, 'add', '-A');
      git(work, 'commit', '--quiet', '-m', 'files');
      const bare = path.join(served, 'templates', `${id}.git`);
      await fsp.mkdir(path.dirname(bare), { recursive: true });
      git(dir, 'clone', '--quiet', '--bare', work, bare);
      return `${server.url}/templates/${id}.git`;
    }
    const body = (url: string, extra: Record<string, unknown> = {}) => ({ slug: 'hello', name: 'Hello', template: { id: 'haluworld', url, insecureHttp: true }, ...extra });
    const gitChildren = () => descendantProcesses().filter((p) => /\bgit\b/.test(p.args));

    beforeEach(async () => {
      served = path.join(dir, 'served');
      server = await startAnonymousGitServer({ root: served });
    });
    afterEach(async () => {
      await server.close();
    });

    it('POST /control/projects/template: a clone of the template with the dialog\'s title, answered like POST /control/projects', async () => {
      await start();
      const url = await template('haluworld', { '.hlg': HLG, 'graphs/main.yml': 'nodes: []\n' });
      const r = await call('POST', '/control/projects/template', { json: body(url) });
      expect(r.status, r.body.toString()).toBe(200);
      expect(r.json).toEqual({ slug: 'hello', name: 'Hello', running: false });
      const root = path.join(home, 'projects', 'hello');
      const log = execFileSync('git', ['log', '--format=%s|%an'], { cwd: root, env: env(), encoding: 'utf8' }).trim().split('\n');
      expect(log).toEqual(['halugraph: new project hello from the template haluworld|An Artist', 'files|M', 'empty start|M']);
      expect(execFileSync('git', ['remote'], { cwd: root, env: env(), encoding: 'utf8' })).toBe('');
      expect((await call('GET', '/control/projects')).json).toEqual({ projects: [{ slug: 'hello', name: 'Hello', running: false }] });
      expect(fs.readdirSync(path.join(home, 'projects'))).toEqual(['hello']);
      // a taken name
      const again = await call('POST', '/control/projects/template', { json: body(url) });
      expect([again.status, again.json.code]).toEqual([409, 'exists']);
      // a project named "template" is still an ordinary project (GET /control/projects/template)
      await fakeProject('template');
      expect((await call('GET', '/control/projects/template')).json).toMatchObject({ slug: 'template' });
    });

    it('refuses a malformed request with 400 bad-request before anything runs', async () => {
      await start();
      const url = `${server.url}/templates/haluworld.git`;
      const bad: unknown[] = [
        { template: { id: 'haluworld', url, insecureHttp: true } },
        body(url, { slug: 'Bad Slug' }),
        body(url, { name: 5 }),
        body(url, { name: 'x'.repeat(201) }),
        body(url, { description: 'x'.repeat(10_001) }),
        body(url, { template: null }),
        body(url, { template: 'haluworld' }),
        body(url, { template: { url, insecureHttp: true } }),
        body(url, { template: { id: 'Not A Slug', url, insecureHttp: true } }),
        body(url, { template: { id: 'haluworld', insecureHttp: true } }),
        body(url, { template: { id: 'haluworld', url } }), // http without insecureHttp
        body(url, { template: { id: 'haluworld', url: 'https://github.com/<owner>/haluworld.git' } }),
        body(url, { template: { id: 'haluworld', url: 'ssh://git@github.com/a/b.git', insecureHttp: true } }),
        body(url, { template: { id: 'haluworld', url: 'http://example.org/a.git', insecureHttp: true } }),
        body(url, { template: { id: 'haluworld', url, insecureHttp: 'yes' } }),
        body(url, { template: { id: 'haluworld', url, insecureHttp: true, branch: '-f' } }),
        body(url, { template: { id: 'haluworld', url, insecureHttp: true, branch: 7 } }),
      ];
      for (const json of bad) {
        const r = await call('POST', '/control/projects/template', { json });
        expect([r.status, r.json?.code], JSON.stringify(json)).toEqual([400, 'bad-request']);
      }
      expect((await call('POST', '/control/projects/template', { json: [1, 2] })).status).toBe(400); // not an object (every route)
      expect(fs.readdirSync(path.join(home, 'projects'))).toEqual([]);
    });

    it('every refusal of the clone passes through with its status and code; nothing is left', async () => {
      await start({ templateLimits: { maxEntries: 5 } });
      const noHlg = await template('nohlg', { 'README.md': 'x' });
      const linky = await template('linky', { '.hlg': HLG, k: { symlink: '/etc/passwd' } });
      const big = await template('big', { '.hlg': HLG, a: '1', b: '2', c: '3', d: '4', e: '5' });
      for (const [url, status, code] of [
        [noHlg, 409, 'not-a-project'],
        [linky, 422, 'template-invalid'],
        [big, 413, 'template-too-large'],
        [`${server.url}/templates/missing.git`, 502, 'template-unavailable'],
      ] as const) {
        const r = await call('POST', '/control/projects/template', { json: body(url) });
        expect([r.status, r.json?.code], `${url}: ${r.body.toString()}`).toEqual([status, code]);
        expect(typeof r.json.error).toBe('string');
        expect(fs.readdirSync(path.join(home, 'projects'))).toEqual([]);
      }
    });

    it('the time budget → 504 timeout (git killed)', async () => {
      const sockets = new Set<net.Socket>();
      const stall = net.createServer((s) => void sockets.add(s.on('error', () => undefined)));
      await new Promise<void>((r) => stall.listen(0, '127.0.0.1', () => r()));
      try {
        await start({ templateLimits: { budgetMs: 800 } });
        const r = await call('POST', '/control/projects/template', { json: body(`http://127.0.0.1:${(stall.address() as net.AddressInfo).port}/templates/x.git`) });
        expect([r.status, r.json?.code]).toEqual([504, 'timeout']);
        expect(fs.readdirSync(path.join(home, 'projects'))).toEqual([]);
        expect(gitChildren()).toEqual([]);
      } finally {
        for (const s of sockets) s.destroy();
        await new Promise((r) => stall.close(r));
      }
    });

    it('the name being cloned is taken at once: create, import, a rename to or from it and a second clone answer 409 instead of waiting behind the clone; a failed clone changes nothing', async () => {
      const sockets = new Set<net.Socket>();
      const stall = net.createServer((s) => void sockets.add(s.on('error', () => undefined)));
      await new Promise<void>((r) => stall.listen(0, '127.0.0.1', () => r()));
      try {
        await start({ templateLimits: { budgetMs: 120_000 } });
        await fakeProject('old');
        const url = `http://127.0.0.1:${(stall.address() as net.AddressInfo).port}/templates/x.git`;
        const clone = call('POST', '/control/projects/template', { json: body(url) });
        expect(await until(() => sockets.size > 0, 10_000)).toBe(true);
        // a call queued behind the clone's lock would answer only when the clone ends (minutes later)
        const answer = async (p: Promise<Answer>) => {
          const a = await Promise.race([p, new Promise<'queued'>((r) => setTimeout(() => r('queued'), 10_000))]);
          return a === 'queued' ? 'queued' : [a.status, a.json?.code, a.json?.error];
        };
        const taken = [409, 'exists', 'a project named "hello" is being made from a template'];
        expect(await answer(call('POST', '/control/projects/old/rename', { json: { to: 'hello' } }))).toEqual(taken);
        expect(await answer(call('POST', '/control/projects/hello/rename', { json: { to: 'other' } }))).toEqual(taken);
        expect(await answer(call('POST', '/control/projects', { json: { slug: 'hello' } }))).toEqual(taken);
        expect(await answer(call('POST', '/control/projects/template', { json: body(`${server.url}/templates/haluworld.git`) }))).toEqual(taken);
        expect(await answer(call('POST', '/control/projects/import?slug=hello&branch=main', { body: 'not a bundle' }))).toEqual(taken);
        // other names go ahead
        expect((await call('POST', '/control/projects', { json: { slug: 'fresh' } })).status).toBe(200);
        // the template's host goes away: the clone fails, the old project is untouched, the name is free again
        for (const s of sockets) s.destroy();
        stall.close();
        const r = await clone;
        expect([r.status, r.json?.code]).toEqual([502, 'template-unavailable']);
        expect(fs.readdirSync(path.join(home, 'projects')).sort()).toEqual(['fresh', 'old']);
        expect((await call('POST', '/control/projects/old/rename', { json: { to: 'hello' } })).status).toBe(200);
        expect(fs.readdirSync(path.join(home, 'projects')).sort()).toEqual(['fresh', 'hello']);
        expect(gitChildren()).toEqual([]);
      } finally {
        for (const s of sockets) s.destroy();
        stall.close();
      }
    });

    it('a shutdown during a clone stops git and removes the staging folder before the supervisor is closed', async () => {
      const sockets = new Set<net.Socket>();
      const stall = net.createServer((s) => void sockets.add(s.on('error', () => undefined)));
      await new Promise<void>((r) => stall.listen(0, '127.0.0.1', () => r()));
      try {
        await start();
        const answer = call('POST', '/control/projects/template', { json: body(`http://127.0.0.1:${(stall.address() as net.AddressInfo).port}/templates/x.git`) }).catch((e: Error) => e);
        expect(await until(() => sockets.size > 0, 10_000)).toBe(true);
        expect(fs.readdirSync(path.join(home, 'projects')).filter((n) => n.startsWith('.template-hello-'))).toHaveLength(1);
        await sup!.close();
        sup = null;
        expect(fs.readdirSync(path.join(home, 'projects'))).toEqual([]);
        expect(gitChildren()).toEqual([]);
        const a = await answer;
        if (!(a instanceof Error)) expect(a.status).toBe(503);
      } finally {
        for (const s of sockets) s.destroy();
        await new Promise((r) => stall.close(r));
      }
    });

    it('an older supervisor without the route answers 405 without a code (the gateway reads it as "outdated")', async () => {
      await start();
      // what an older supervisor does with POST /control/projects/template: only GET /control/projects/<slug> matches
      const r = await call('POST', '/control/projects/some-project', { json: {} });
      expect(r.status).toBe(405);
      expect(r.json.code).toBeUndefined();
    });
  });

  describe('the site archive (spec §13.13 Publish)', () => {
    /** A succeeded compile of `slug` with these build files. */
    async function built(slug: string, id: string, files: Record<string, string | Buffer>, state = 'succeeded'): Promise<string> {
      const root = await fakeProject(slug);
      await fsp.mkdir(path.join(root, 'agents', 'compiles', id), { recursive: true });
      await fsp.writeFile(path.join(root, 'agents', 'compiles', id, 'compile.json'), JSON.stringify({ id, graph: 'main', requestedAt: 'x', state, finishedAt: '2026-10-01T10:00:00.000Z' }));
      const build = path.join(root, 'agents', 'compiles', 'build', id);
      for (const [name, body] of Object.entries(files)) {
        await fsp.mkdir(path.dirname(path.join(build, name)), { recursive: true });
        await fsp.writeFile(path.join(build, name), body);
      }
      return build;
    }
    const REQ = { compile: 'latest', maxFiles: 100, maxBytes: 1024 * 1024 };
    const snapshot = async (): Promise<string[]> => {
      const out: string[] = [];
      const walk = async (d: string): Promise<void> => {
        for (const e of await fsp.readdir(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          const st = await fsp.lstat(p);
          out.push(`${path.relative(home, p)} ${st.size} ${st.mtimeMs}`);
          if (e.isDirectory()) await walk(p);
        }
      };
      await walk(home);
      return out.sort();
    };

    it('streams the build with exactly its content type; starts no project server and writes nothing into the home', async () => {
      await start();
      await built('neon', '20261001-100000', { 'index.html': '<h1>neon</h1>', 'assets/app.js': 'go()', '.env': 'secret' });
      const before = await snapshot();
      const r = await call('POST', '/control/projects/neon/site-archive', { json: REQ });
      expect(r.status).toBe(200);
      expect(r.headers['content-type']).toBe('application/x-halugraph-site');
      const nl = r.body.indexOf(0x0a);
      expect(JSON.parse(r.body.subarray(0, nl).toString())).toEqual({ v: 1, compile: '20261001-100000', files: 2, bytes: 17, pathBytes: 23, skipped: 1 });
      expect(r.body.subarray(-2).equals(Buffer.from([0, 0]))).toBe(true);
      expect(r.body.includes(Buffer.from('secret'))).toBe(false);
      expect((await call('GET', '/control/projects/neon')).json).toMatchObject({ running: false });
      expect(fs.existsSync(path.join(home, 'projects', 'neon', 'fake-pid'))).toBe(false);
      expect(await snapshot()).toEqual(before);
      // by id too
      expect((await call('POST', '/control/projects/neon/site-archive', { json: { ...REQ, compile: '20261001-100000' } })).status).toBe(200);
    });

    it('refusals are structured JSON; its 404s always carry a code', async () => {
      await start();
      await fakeProject('empty');
      await built('neon', '20261001-100000', { 'index.html': 'i', 'a.txt': 'x'.repeat(2000) });
      await built('failed', '20261001-100000', { 'index.html': 'i' }, 'failed');
      const linked = await built('linked', '20261001-100000', { 'index.html': 'i' });
      await fsp.symlink('/etc/passwd', path.join(linked, 'p.txt'));
      const cases: [string, unknown, number, Record<string, unknown>][] = [
        ['nope', REQ, 404, { code: 'not-found' }],
        ['empty', REQ, 409, { code: 'nothing-built' }],
        ['failed', { ...REQ, compile: '20261001-100000' }, 404, { code: 'no-such-build' }],
        ['neon', { ...REQ, compile: '20261002-100000' }, 404, { code: 'no-such-build' }],
        ['neon', { ...REQ, maxBytes: 1000 }, 413, { code: 'too-large', rule: 'bytes', bytes: 2001, limit: 1000 }],
        ['neon', { ...REQ, maxFiles: 1 }, 413, { code: 'too-large', rule: 'files', count: 2, limit: 1 }],
        ['linked', REQ, 422, { code: 'refused-content', rule: 'symlink', path: 'p.txt' }],
      ];
      for (const [slug, json, status, body] of cases) {
        const r = await call('POST', `/control/projects/${slug}/site-archive`, { json });
        expect([r.status, r.json], slug).toEqual([status, expect.objectContaining(body)]);
        expect(r.headers['content-type']).toMatch(/^application\/json/);
        for (const k of Object.keys(r.json)) expect(['error', 'code', 'rule', 'path', 'other', 'count', 'bytes', 'limit', 'hint']).toContain(k);
      }
    });

    it('refuses a malformed request with 400 bad-request, and other methods with 405', async () => {
      await start();
      await built('neon', '20261001-100000', { 'index.html': 'i' });
      for (const json of [{}, { ...REQ, extra: 1 }, { ...REQ, compile: 'newest' }, { ...REQ, compile: '../x' }, { ...REQ, maxFiles: 0 }, { ...REQ, maxFiles: 20_001 }, { ...REQ, maxFiles: 1.5 }, { ...REQ, maxFiles: '5' }, { ...REQ, maxBytes: 0 }, { ...REQ, maxBytes: 2 ** 30 + 1 }, [1]]) {
        const r = await call('POST', '/control/projects/neon/site-archive', { json });
        expect([r.status, r.json?.code], JSON.stringify(json)).toEqual([400, json instanceof Array ? undefined : 'bad-request']);
      }
      expect((await call('GET', '/control/projects/neon/site-archive')).status).toBe(405);
    });

    it('stops streaming when the gateway goes away, and keeps answering', async () => {
      await start();
      await built('neon', '20261001-100000', { 'index.html': 'i', 'big.bin': Buffer.alloc(20 * 1024 * 1024, 3) });
      await new Promise<void>((resolve) => {
        const req = http.request({ host: '127.0.0.1', port: sup!.port, method: 'POST', path: '/control/projects/neon/site-archive', headers: { [WORKSPACE_KEY_HEADER]: KEY, 'content-type': 'application/json' }, agent: false }, (res) => {
          res.once('data', () => {
            req.destroy();
            resolve();
          });
        });
        req.on('error', () => undefined);
        req.end(JSON.stringify({ ...REQ, maxBytes: 64 * 1024 * 1024 }));
      });
      expect(await until(() => logs.some((l) => l.includes('site archive of neon') && l.includes('gone')))).toBe(true);
      expect((await call('GET', '/control/projects')).status).toBe(200);
    });
  });

  describe('(agent compiles) the disk state: PUT /control/disk → disk.json (spec §13.5)', () => {
    const GIB = 1024 ** 3;
    const STATE = { level: 'full', usedBytes: 49.5 * GIB, quotaBytes: 50 * GIB, hostLow: false, measuredAt: '2026-10-01T10:00:00.000Z' };
    const mode = (p: string): number => fs.lstatSync(p).mode & 0o777;
    /** The supervisor's private folder below `root` (`hlg-disk-XXXXXX`, mkdtemp). */
    const diskDirIn = (root: string): string => {
      const names = fs.readdirSync(root).filter((n) => /^hlg-disk-[A-Za-z0-9]{6}$/.test(n));
      expect(names).toHaveLength(1);
      return path.join(root, names[0]);
    };
    async function startWithDiskRoot(): Promise<{ root: string; folder: string; file: string }> {
      const root = path.join(dir, 'tmp root ü');
      await fsp.mkdir(root);
      await start({ diskStateRoot: root });
      const folder = diskDirIn(root);
      return { root, folder, file: path.join(folder, 'disk.json') };
    }

    it('writes the checked state (a fresh object) atomically, 0600, into a private 0700 folder made at start; the project spec carries its path', async () => {
      const { folder, file } = await startWithDiskRoot();
      expect(mode(folder)).toBe(0o700);
      expect(fs.readdirSync(folder)).toEqual([]); // nothing until the gateway says something
      const r = await call('PUT', '/control/disk', { json: { ...STATE, extra: 'dropped' } });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(r.json).toEqual({ ok: true });
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(STATE);
      expect(mode(file)).toBe(0o600);
      expect(fs.readdirSync(folder)).toEqual(['disk.json']); // no temp file left
      // the next one replaces it
      const next = { level: null, usedBytes: null, quotaBytes: null, hostLow: true, measuredAt: null };
      expect((await call('PUT', '/control/disk', { json: next })).status).toBe(200);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(next);
      // every project server is told where it is
      const root = await fakeProject('p1');
      expect((await call('POST', '/control/projects/p1/start', { json: START('p1') })).status).toBe(200);
      expect(JSON.parse(fs.readFileSync(path.join(root, 'fake-spec.json'), 'utf8')).diskStateFile).toBe(file);
      // a push is not the user's activity: it never keeps a workspace awake
      expect((await call('GET', '/control/activity')).json.lastActivityAt).toBeNull();
    });
    it('many pushes at once: every answer 200, the file always whole, no temp file left', async () => {
      const { folder, file } = await startWithDiskRoot();
      const states = Array.from({ length: 20 }, (_, i) => ({ ...STATE, usedBytes: i * GIB }));
      const answers = await Promise.all(states.map((json) => call('PUT', '/control/disk', { json })));
      expect(answers.map((a) => a.status)).toEqual(states.map(() => 200));
      expect(states).toContainEqual(JSON.parse(fs.readFileSync(file, 'utf8')));
      expect(fs.readdirSync(folder)).toEqual(['disk.json']);
    });
    it('refuses a malformed body with 400 (bad-request), a large one with 413, another method with 405 — the last state stays', async () => {
      const { file } = await startWithDiskRoot();
      expect((await call('PUT', '/control/disk', { json: STATE })).status).toBe(200);
      for (const json of [{ ...STATE, level: 'nearly' }, { ...STATE, hostLow: 'yes' }, { ...STATE, usedBytes: -1 }, [STATE], 'full', null]) {
        const r = await call('PUT', '/control/disk', { json });
        expect(r.status, JSON.stringify(json)).toBe(400);
        expect(r.json.code).toBe('bad-request');
      }
      expect((await call('PUT', '/control/disk', { body: '{not json', headers: { 'content-type': 'application/json' } })).status).toBe(400);
      expect((await call('PUT', '/control/disk', { json: { ...STATE, pad: 'x'.repeat(5000) } })).status).toBe(413);
      expect((await call('POST', '/control/disk', { json: STATE })).status).toBe(405);
      expect((await call('PUT', '/control/disk', { json: STATE, key: null })).status).toBe(403);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(STATE);
    });
    it('never writes through a link put in place of the file, of its temp file or of the folder; a removed folder is made again', async () => {
      const { root, folder, file } = await startWithDiskRoot();
      const victim = path.join(dir, 'victim.txt');
      await fsp.writeFile(victim, 'keep me');
      // a link at disk.json: replaced, never followed
      await fsp.symlink(victim, file);
      expect((await call('PUT', '/control/disk', { json: STATE })).status).toBe(200);
      expect(fs.lstatSync(file).isFile()).toBe(true);
      expect(fs.readFileSync(victim, 'utf8')).toBe('keep me');
      // links at every name a temp file could take: none is followed
      for (let i = 0; i < 3; i++) await fsp.symlink(victim, path.join(folder, `disk.json.tmp-${i}`)).catch(() => undefined);
      await fsp.symlink(victim, path.join(folder, 'disk.json.tmp'));
      expect((await call('PUT', '/control/disk', { json: { ...STATE, hostLow: true } })).status).toBe(200);
      expect(fs.readFileSync(victim, 'utf8')).toBe('keep me');
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).hostLow).toBe(true);
      // the folder removed (a /tmp clean-up): made again, private
      await fsp.rm(folder, { recursive: true, force: true });
      expect((await call('PUT', '/control/disk', { json: STATE })).status).toBe(200);
      expect(mode(folder)).toBe(0o700);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(STATE);
      // the folder replaced by a link to another folder: the link goes, a private folder takes its place
      const elsewhere = path.join(dir, 'elsewhere');
      await fsp.mkdir(elsewhere);
      await fsp.rm(folder, { recursive: true, force: true });
      await fsp.symlink(elsewhere, folder);
      expect((await call('PUT', '/control/disk', { json: STATE })).status).toBe(200);
      expect(fs.lstatSync(folder).isDirectory()).toBe(true);
      expect(fs.readdirSync(elsewhere)).toEqual([]);
      expect(diskDirIn(root)).toBe(folder);
    });
    it('a folder whose mode was changed (0755, 0500: still readable) is made private (0700) again by the next push, which writes the state', async () => {
      const { folder, file } = await startWithDiskRoot();
      for (const changed of [0o755, 0o500]) {
        await fsp.chmod(folder, changed);
        expect(mode(folder)).toBe(changed);
        const json = { ...STATE, usedBytes: changed };
        const r = await call('PUT', '/control/disk', { json });
        expect(r.status, JSON.stringify(r.json)).toBe(200);
        expect(mode(folder)).toBe(0o700);
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(json);
      }
    });
    it('a folder put in place of the file or of its temp file is removed (its links never followed): the next push writes the state', async () => {
      const { folder, file } = await startWithDiskRoot();
      const victim = path.join(dir, 'victim dir');
      await fsp.mkdir(victim);
      await fsp.writeFile(path.join(victim, 'keep.txt'), 'keep me');
      /** A non-empty folder at `at`: a file, a sub-folder and a link to the victim folder inside. */
      const plantFolder = async (at: string): Promise<void> => {
        await fsp.mkdir(path.join(at, 'sub'), { recursive: true });
        await fsp.writeFile(path.join(at, 'sub', 'x.json'), '{}');
        await fsp.symlink(victim, path.join(at, 'link'));
      };
      expect((await call('PUT', '/control/disk', { json: STATE })).status).toBe(200);
      // a folder at the temp name: removed, the push goes through
      await plantFolder(`${file}.tmp`);
      const hostLow = { ...STATE, hostLow: true };
      const r1 = await call('PUT', '/control/disk', { json: hostLow });
      expect(r1.status, JSON.stringify(r1.json)).toBe(200);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(hostLow);
      expect(fs.readdirSync(folder)).toEqual(['disk.json']);
      // a folder at disk.json: removed, the state takes its place
      await fsp.rm(file);
      await plantFolder(file);
      const r2 = await call('PUT', '/control/disk', { json: STATE });
      expect(r2.status, JSON.stringify(r2.json)).toBe(200);
      expect(fs.lstatSync(file).isFile()).toBe(true);
      expect(mode(file)).toBe(0o600);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(STATE);
      expect(fs.readdirSync(folder)).toEqual(['disk.json']);
      // an empty folder at either name too
      await fsp.mkdir(`${file}.tmp`);
      expect((await call('PUT', '/control/disk', { json: hostLow })).status).toBe(200);
      await fsp.rm(file);
      await fsp.mkdir(file);
      expect((await call('PUT', '/control/disk', { json: STATE })).status).toBe(200);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(STATE);
      expect(fs.readdirSync(folder)).toEqual(['disk.json']);
      // the links inside were never followed
      expect(fs.readdirSync(victim)).toEqual(['keep.txt']);
      expect(fs.readFileSync(path.join(victim, 'keep.txt'), 'utf8')).toBe('keep me');
    });
    it.skipIf(process.platform !== 'linux')('a link swapped in for the folder during a push (after the folder was checked) is never followed: the state goes into the folder opened (Linux: written through /proc/self/fd; cloud mode is Linux-only, spec §13)', async () => {
      const root = path.join(dir, 'tmp root ü');
      await fsp.mkdir(root);
      const victim = path.join(dir, 'victim dir');
      await fsp.mkdir(victim);
      await fsp.writeFile(path.join(victim, 'disk.json'), 'VICTIM');
      let folder = '';
      let moved = '';
      await start({
        diskStateRoot: root,
        diskWriteHooks: {
          beforeWrite: async () => {
            if (moved) return;
            moved = `${folder} moved`;
            await fsp.rename(folder, moved);
            await fsp.symlink(victim, folder);
          },
        },
      });
      folder = diskDirIn(root);
      const hostLow = { ...STATE, hostLow: true };
      const r = await call('PUT', '/control/disk', { json: hostLow });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      // nothing written, renamed or removed through the link
      expect(fs.readdirSync(victim)).toEqual(['disk.json']);
      expect(fs.readFileSync(path.join(victim, 'disk.json'), 'utf8')).toBe('VICTIM');
      // the state is in the folder that was checked, wherever it is now
      expect(fs.readdirSync(moved)).toEqual(['disk.json']);
      expect(JSON.parse(fs.readFileSync(path.join(moved, 'disk.json'), 'utf8'))).toEqual(hostLow);
      expect(mode(path.join(moved, 'disk.json'))).toBe(0o600);
      // the next push: the link goes, a private folder takes its place
      expect((await call('PUT', '/control/disk', { json: STATE })).status).toBe(200);
      expect(fs.lstatSync(folder).isDirectory()).toBe(true);
      expect(mode(folder)).toBe(0o700);
      expect(JSON.parse(fs.readFileSync(path.join(folder, 'disk.json'), 'utf8'))).toEqual(STATE);
      expect(fs.readFileSync(path.join(victim, 'disk.json'), 'utf8')).toBe('VICTIM');
    });
    it('a write that fails (a full /tmp) removes its temp file; the last state stays and the next push writes', async () => {
      let full = false;
      const root = path.join(dir, 'tmp root ü');
      await fsp.mkdir(root);
      await start({
        diskStateRoot: root,
        diskWriteHooks: {
          write: async (fh, data) => {
            if (!full) return fh.writeFile(data);
            await fh.writeFile(data.slice(0, 7)); // a partial temp file, then the tmpfs is full
            throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
          },
        },
      });
      const folder = diskDirIn(root);
      const file = path.join(folder, 'disk.json');
      expect((await call('PUT', '/control/disk', { json: STATE })).status).toBe(200);
      full = true;
      const r = await call('PUT', '/control/disk', { json: { ...STATE, hostLow: true } });
      expect(r.status).not.toBe(200);
      expect(fs.readdirSync(folder)).toEqual(['disk.json']); // no partial temp file left
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(STATE);
      full = false;
      expect((await call('PUT', '/control/disk', { json: { ...STATE, hostLow: true } })).status).toBe(200);
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).hostLow).toBe(true);
      expect(fs.readdirSync(folder)).toEqual(['disk.json']);
    });
    it('leaves no folder behind when it cannot listen (the port taken)', async () => {
      const root = path.join(dir, 'tmp root');
      await fsp.mkdir(root);
      const taken = http.createServer();
      await new Promise<void>((r) => taken.listen(0, '127.0.0.1', r));
      try {
        const port = (taken.address() as net.AddressInfo).port;
        await expect(start({ diskStateRoot: root, port })).rejects.toThrow(/EADDRINUSE/);
        sup = null;
        expect(fs.readdirSync(root)).toEqual([]);
      } finally {
        taken.close();
      }
    });
    it('removes its folder when it closes', async () => {
      const { root } = await startWithDiskRoot();
      expect((await call('PUT', '/control/disk', { json: STATE })).status).toBe(200);
      await sup!.close();
      sup = null;
      expect(fs.readdirSync(root)).toEqual([]);
    });
  });

  describe('(halugraph AI, spec §13.17) the forwarder and the OpenCode files', () => {
    const AI_START = { model: 'gemini-3.8-flash', thinking: 'medium', contextTokens: 1048576, maxOutputTokens: 32000, price: { input: 0.75, output: 3.75, cachedInput: 0.075 } } as const;
    const socketDir = () => path.join(dir, 'run', 'ai');
    const aiDir = () => path.join(dir, 'tmp', 'halugraph-ai');
    const aiOptions = (over: Partial<NonNullable<SupervisorOptions['ai']>> = {}): NonNullable<SupervisorOptions['ai']> => ({ listen: { host: '127.0.0.1', port: 0 }, socketPath: path.join(socketDir(), 'gemini.sock'), dir: aiDir(), ...over });
    const mode = (f: string) => fs.lstatSync(f).mode & 0o777;
    /** The run folder's ai/ (wsd makes it) and the folder /tmp is in the container. */
    async function hostFolders(): Promise<void> {
      await fsp.mkdir(socketDir(), { recursive: true });
      await fsp.mkdir(path.dirname(aiDir()), { recursive: true });
    }
    const specOf = (root: string) => JSON.parse(fs.readFileSync(path.join(root, 'fake-spec.json'), 'utf8')) as Record<string, unknown>;
    /** A POST through the forwarder, as OpenCode sends one. */
    const throughForwarder = (port: number): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/v1beta/models/gemini-3.8-flash:generateContent', headers: { 'content-type': 'application/json', 'content-length': '2' }, agent: false }, (res) => {
          const c: Buffer[] = [];
          res.on('data', (d: Buffer) => c.push(d));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(c).toString('utf8') }));
        });
        req.on('error', reject);
        req.end('{}');
      });

    it('with the socket folder, ai.key (0600, aiKeyOf(the workspace key)) is in place before the supervisor is ready, and the forwarder pipes to the socket', async () => {
      await hostFolders();
      // a slow write: start() (the ready line comes right after it) still finds the key in place
      let wrote = 0;
      await start({ ai: aiOptions(), aiWriteHooks: { beforeWrite: async () => void (wrote++, await new Promise((r) => setTimeout(r, 300))) } });
      expect(wrote).toBe(1);
      const keyFile = path.join(aiDir(), 'ai.key');
      expect(fs.readFileSync(keyFile, 'utf8')).toBe(`${aiKeyOf(KEY)}\n`);
      expect(mode(keyFile)).toBe(0o600);
      expect(mode(aiDir())).toBe(0o700);
      expect(fs.readdirSync(aiDir())).toEqual(['ai.key']);
      // the workspace key itself is in no file of the folder
      expect(fs.readFileSync(keyFile, 'utf8')).not.toContain(KEY);
      const port = sup!.aiPort!;
      expect(port).toBeGreaterThan(0);
      // nobody listens on the socket yet: the forwarder's own 503
      expect(await throughForwarder(port)).toEqual({ status: 503, body: aiErrorBody('unreachable') });
      // the broker binds: the bytes reach it
      const broker = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ path: req.url, key: req.headers['x-goog-api-key'] ?? null }));
      });
      await new Promise<void>((r) => broker.listen(path.join(socketDir(), 'gemini.sock'), () => r()));
      try {
        expect(await throughForwarder(port)).toEqual({ status: 200, body: JSON.stringify({ path: '/v1beta/models/gemini-3.8-flash:generateContent', key: null }) });
      } finally {
        broker.close();
      }
    });

    it("an earlier run's files in the folder are removed first; the key is the new start's", async () => {
      await hostFolders();
      await fsp.mkdir(aiDir(), { mode: 0o755 });
      for (const f of ['ai.key', 'opencode.json', 'opencode', 'ai.key.tmp', 'stray']) await fsp.writeFile(path.join(aiDir(), f), 'old');
      await fsp.mkdir(path.join(aiDir(), 'sub'));
      await start({ ai: aiOptions() });
      expect(fs.readdirSync(aiDir())).toEqual(['ai.key']);
      expect(fs.readFileSync(path.join(aiDir(), 'ai.key'), 'utf8')).toBe(`${aiKeyOf(KEY)}\n`);
      expect(mode(aiDir())).toBe(0o700);
    });

    it('without the socket folder (an older wsd): no files, no forwarder, the supervisor starts; a start with ai gets none', async () => {
      await fsp.mkdir(path.dirname(aiDir()), { recursive: true });
      await start({ ai: aiOptions() });
      expect(sup!.aiPort).toBeNull();
      expect(fs.existsSync(aiDir())).toBe(false);
      expect(logs.some((l) => /^supervisor: ai: no socket folder \(an older wsd, or one started before user halugraph-ai existed\)/.test(l))).toBe(true);
      const root = await fakeProject('p1');
      expect((await call('POST', '/control/projects/p1/start', { json: { ...START('p1'), ai: AI_START } })).status).toBe(200);
      expect('ai' in specOf(root)).toBe(false);
      expect(fs.existsSync(aiDir())).toBe(false);
    });

    it('a socket "folder" that is a link or a file counts as none', async () => {
      await fsp.mkdir(path.dirname(aiDir()), { recursive: true });
      const real = path.join(dir, 'elsewhere');
      await fsp.mkdir(real);
      await fsp.mkdir(path.dirname(socketDir()), { recursive: true });
      await fsp.symlink(real, socketDir());
      await start({ ai: aiOptions() });
      expect(sup!.aiPort).toBeNull();
      expect(fs.existsSync(aiDir())).toBe(false);
    });

    it('a pre-existing folder that is a link (or a file) → unavailable; the target is never touched', async () => {
      await hostFolders();
      const target = path.join(dir, 'target');
      await fsp.mkdir(target);
      await fsp.writeFile(path.join(target, 'ai.key'), 'theirs');
      await fsp.writeFile(path.join(target, 'keep'), 'mine');
      await fsp.chmod(target, 0o755);
      await fsp.symlink(target, aiDir());
      await start({ ai: aiOptions() });
      expect(sup!.aiPort).toBeNull();
      expect(fs.readlinkSync(aiDir())).toBe(target);
      expect(fs.readdirSync(target).sort()).toEqual(['ai.key', 'keep']);
      expect(fs.readFileSync(path.join(target, 'ai.key'), 'utf8')).toBe('theirs');
      expect(mode(target)).toBe(0o755);
      expect(logs.some((l) => /^supervisor: ai: .*halugraph AI is unavailable/.test(l))).toBe(true);
      const root = await fakeProject('p1');
      expect((await call('POST', '/control/projects/p1/start', { json: { ...START('p1'), ai: AI_START } })).status).toBe(200);
      expect('ai' in specOf(root)).toBe(false);
      expect(fs.readdirSync(target).sort()).toEqual(['ai.key', 'keep']);
      await sup!.close();
      sup = null;
      // a file in its place: the same
      await fsp.rm(aiDir());
      await fsp.writeFile(aiDir(), 'a file');
      await start({ ai: aiOptions() });
      expect(sup!.aiPort).toBeNull();
      expect(fs.readFileSync(aiDir(), 'utf8')).toBe('a file');
    });

    it('a forwarder that cannot listen (the port taken) → unavailable, logged; the supervisor still starts', async () => {
      await hostFolders();
      const taken = net.createServer();
      await new Promise<void>((r) => taken.listen(0, '127.0.0.1', r));
      try {
        const port = (taken.address() as net.AddressInfo).port;
        await start({ ai: aiOptions({ listen: { host: '127.0.0.1', port } }) });
        expect(sup!.aiPort).toBeNull();
        expect(logs.some((l) => /^supervisor: ai: .*EADDRINUSE/.test(l))).toBe(true);
        const root = await fakeProject('p1');
        expect((await call('POST', '/control/projects/p1/start', { json: { ...START('p1'), ai: AI_START } })).status).toBe(200);
        expect('ai' in specOf(root)).toBe(false);
      } finally {
        taken.close();
      }
    });

    it('(brands, spec §13.18) the offered AIs of a start reach the project server as they came; without them no field', async () => {
      await hostFolders();
      await start({ ai: aiOptions() });
      const root = await fakeProject('p1');
      expect((await call('POST', '/control/projects/p1/start', { json: { ...START('p1'), agents: ['codex', 'later', 'site'] } })).status).toBe(200);
      expect(specOf(root).agents).toEqual(['codex', 'site']);
      const root2 = await fakeProject('p2');
      expect((await call('POST', '/control/projects/p2/start', { json: START('p2') })).status).toBe(200);
      expect('agents' in specOf(root2)).toBe(false);
      const root3 = await fakeProject('p3');
      expect((await call('POST', '/control/projects/p3/start', { json: { ...START('p3'), agents: 'codex' } })).status).toBe(400);
      expect(root3).toBeTruthy();
    });
    it('(brands, spec §13.18) the names of the site come with each request: they reach the project server and opencode.json; broken or none: halugraph', async () => {
      await hostFolders();
      await start({ ai: aiOptions() });
      const names = { name: 'Sample Studio', site: 'studio.example.org', aiName: 'Sample AI', ownAi: true };
      const config = async (slug: string, header?: string) => {
        const root = await fakeProject(slug);
        const headers = header === undefined ? undefined : { [SITE_NAMES_HEADER]: header };
        expect((await call('POST', `/control/projects/${slug}/start`, { json: { ...START(slug), ai: AI_START }, headers })).status).toBe(200);
        return { spec: specOf(root), text: fs.readFileSync(path.join(aiDir(), 'opencode.json'), 'utf8') };
      };
      const branded = await config('p1', JSON.stringify(names));
      expect(branded.spec.names).toEqual(names);
      expect(branded.text).toContain('Gemini 3.8 Flash (Sample AI)');
      expect(branded.text).not.toContain('halugraph AI');
      for (const [slug, header] of [['p2', undefined], ['p3', '{"name":"<b>"}']] as const) {
        const plain = await config(slug, header);
        expect('names' in plain.spec).toBe(false);
        expect(plain.text).toContain('Gemini 3.8 Flash (halugraph AI)');
      }
    });
    it('a project start with ai writes opencode.json (0600) and the launcher (0700); the project server gets their paths; without ai they are removed', async () => {
      await hostFolders();
      await start({ ai: aiOptions() });
      const port = sup!.aiPort!;
      const root = await fakeProject('p1');
      const r = await call('POST', '/control/projects/p1/start', { json: { ...START('p1'), ai: AI_START } });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      const config = path.join(aiDir(), 'opencode.json');
      const launcher = path.join(aiDir(), 'opencode');
      expect(specOf(root).ai).toEqual({ model: 'gemini-3.8-flash', opencodeConfig: config, launcher });
      expect(JSON.parse(fs.readFileSync(config, 'utf8'))).toEqual(
        aiOpencodeConfig({ model: 'gemini-3.8-flash', baseUrl: `http://127.0.0.1:${port}/v1beta`, keyFile: path.join(aiDir(), 'ai.key'), thinking: 'medium', contextTokens: 1048576, maxOutputTokens: 32000, price: AI_START.price }),
      );
      expect(fs.readFileSync(launcher, 'utf8')).toBe(aiOpencodeLauncher({ configPath: config, model: 'gemini-3.8-flash', baseUrl: `http://127.0.0.1:${port}/v1beta`, keyFile: path.join(aiDir(), 'ai.key') }));
      expect(mode(config)).toBe(0o600);
      expect(mode(launcher)).toBe(0o700);
      expect(fs.readdirSync(aiDir()).sort()).toEqual(['ai.key', 'opencode', 'opencode.json']);
      // a start without ai: no field, the two files go (the key stays: the forwarder still runs)
      const root2 = await fakeProject('p2');
      expect((await call('POST', '/control/projects/p2/start', { json: START('p2') })).status).toBe(200);
      expect('ai' in specOf(root2)).toBe(false);
      expect(fs.readdirSync(aiDir())).toEqual(['ai.key']);
      // the folder removed meanwhile (the workspace cleaned /tmp): a start without ai has nothing to remove, quietly;
      // a start with ai makes it again (0700) with all three files
      await fsp.rm(aiDir(), { recursive: true });
      const root3 = await fakeProject('p3');
      expect((await call('POST', '/control/projects/p3/start', { json: START('p3') })).status).toBe(200);
      expect(logs.filter((l) => /^supervisor: ai: /.test(l))).toEqual([]);
      expect(fs.existsSync(aiDir())).toBe(false);
      await call('POST', '/control/projects/p3/stop');
      expect((await call('POST', '/control/projects/p3/start', { json: { ...START('p3'), ai: AI_START } })).status).toBe(200);
      expect(specOf(root3).ai).toEqual({ model: 'gemini-3.8-flash', opencodeConfig: config, launcher });
      expect(fs.readdirSync(aiDir()).sort()).toEqual(['ai.key', 'opencode', 'opencode.json']);
      expect(mode(aiDir())).toBe(0o700);
      expect(fs.readFileSync(path.join(aiDir(), 'ai.key'), 'utf8')).toBe(`${aiKeyOf(KEY)}\n`);
    });

    it('several models: both files offer them, titles go to the cheapest, and the project server gets their names', async () => {
      await hostFolders();
      await start({ ai: aiOptions() });
      const root = await fakeProject('p1');
      const models = [
        { model: 'gemini-4-carbon', thinking: 'medium', price: { input: 4, output: 20, cachedInput: 0.2 }, note: 'strongest reasoning' },
        { model: 'gemini-helium', thinking: 'xhigh', price: { input: 1.5, output: 7.5, cachedInput: 0.075 } },
      ];
      const r = await call('POST', '/control/projects/p1/start', { json: { ...START('p1'), ai: { ...AI_START, model: 'gemini-4-carbon', price: models[0].price, models } } });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      const config = JSON.parse(fs.readFileSync(path.join(aiDir(), 'opencode.json'), 'utf8'));
      expect(config).toMatchObject({ model: 'halugraph/gemini-4-carbon', small_model: 'halugraph/gemini-helium' });
      expect(Object.keys(config.provider.halugraph.models)).toEqual(['gemini-4-carbon', 'gemini-helium']);
      expect(JSON.stringify(config)).not.toContain('strongest reasoning');
      const script = fs.readFileSync(path.join(aiDir(), 'opencode'), 'utf8');
      expect(script).toContain('"small_model":"halugraph/gemini-helium"');
      expect(script).toContain('--halugraph-model=gemini-4-carbon | --halugraph-model=gemini-helium)');
      expect(specOf(root).ai).toEqual({ model: 'gemini-4-carbon', models: ['gemini-4-carbon', 'gemini-helium'], opencodeConfig: path.join(aiDir(), 'opencode.json'), launcher: path.join(aiDir(), 'opencode') });
      const bad = await call('POST', '/control/projects/p1/start', { json: { ...START('p1'), ai: { ...AI_START, models } } });
      expect(bad.status).toBe(400);
    });

    it('a local model: a second provider in both files, its id and name for the project server; malformed: the start as without it', async () => {
      await hostFolders();
      await start({ ai: aiOptions() });
      const root = await fakeProject('p1');
      const local = { model: 'local-test-35b', name: 'Test 35B', contextTokens: 524_288, maxOutputTokens: 32_000 };
      const files = () => ['opencode.json', 'opencode'].map((f) => fs.readFileSync(path.join(aiDir(), f), 'utf8'));
      const begin = async (ai: object) => expect((await call('POST', '/control/projects/p1/start', { json: { ...START('p1'), ai } })).status).toBe(200);
      const gemini = { model: AI_START.model, opencodeConfig: path.join(aiDir(), 'opencode.json'), launcher: path.join(aiDir(), 'opencode') };
      await begin({ ...AI_START, local });
      expect(JSON.parse(files()[0]).provider['halugraph-local']).toMatchObject({ options: { apiKey: `{file:${path.join(aiDir(), 'ai.key')}}` }, models: { 'local-test-35b': { limit: { context: 524_288, output: 32_000 } } } });
      expect(files()[1]).toContain('--halugraph-model=local-test-35b)');
      expect(specOf(root).ai).toEqual({ ...gemini, local: { model: local.model, name: local.name } });
      await call('POST', '/control/projects/p1/stop');
      await begin({ ...AI_START, local: { ...local, contextTokens: 0 } });
      const without = files();
      expect(without.join('')).not.toContain('local-test-35b');
      expect(specOf(root).ai).toEqual(gemini);
    });

    it('the same options again → nothing rewritten (mtimes kept); another model → rewritten; a removed key file is put back', async () => {
      await hostFolders();
      await start({ ai: aiOptions() });
      await fakeProject('p1');
      const files = ['ai.key', 'opencode.json', 'opencode'].map((f) => path.join(aiDir(), f));
      expect((await call('POST', '/control/projects/p1/start', { json: { ...START('p1'), ai: AI_START } })).status).toBe(200);
      const past = new Date(Date.UTC(2020, 0, 1));
      for (const f of files) fs.utimesSync(f, past, past);
      expect((await call('POST', '/control/projects/p1/stop')).status).toBe(200);
      expect((await call('POST', '/control/projects/p1/start', { json: { ...START('p1'), ai: AI_START } })).status).toBe(200);
      for (const f of files) expect(fs.statSync(f).mtimeMs, f).toBe(past.getTime());
      // another model: both files rewritten, the key stays as it is
      expect((await call('POST', '/control/projects/p1/stop')).status).toBe(200);
      const root = path.join(home, 'projects', 'p1');
      expect((await call('POST', '/control/projects/p1/start', { json: { ...START('p1'), ai: { ...AI_START, model: 'gemini-3-pro-preview' } } })).status).toBe(200);
      expect(fs.statSync(files[0]).mtimeMs).toBe(past.getTime());
      expect(fs.statSync(files[1]).mtimeMs).not.toBe(past.getTime());
      expect(fs.statSync(files[2]).mtimeMs).not.toBe(past.getTime());
      expect(fs.readFileSync(files[2], 'utf8')).toContain("exec opencode --model 'halugraph/gemini-3-pro-preview' \"$@\"");
      expect(specOf(root).ai).toMatchObject({ model: 'gemini-3-pro-preview' });
      // a key file the workspace removed (or changed) comes back at the next start
      await fsp.rm(files[0]);
      expect((await call('POST', '/control/projects/p1/stop')).status).toBe(200);
      expect((await call('POST', '/control/projects/p1/start', { json: { ...START('p1'), ai: AI_START } })).status).toBe(200);
      expect(fs.readFileSync(files[0], 'utf8')).toBe(`${aiKeyOf(KEY)}\n`);
      expect(mode(files[0])).toBe(0o600);
    });

    it('a launcher with the right text but another mode (0644: not executable) is rewritten 0700 at the next start', async () => {
      await hostFolders();
      await start({ ai: aiOptions() });
      await fakeProject('p1');
      const launcher = path.join(aiDir(), 'opencode');
      expect((await call('POST', '/control/projects/p1/start', { json: { ...START('p1'), ai: AI_START } })).status).toBe(200);
      fs.chmodSync(launcher, 0o644);
      expect((await call('POST', '/control/projects/p1/stop')).status).toBe(200);
      expect((await call('POST', '/control/projects/p1/start', { json: { ...START('p1'), ai: AI_START } })).status).toBe(200);
      expect(mode(launcher)).toBe(0o700);
    });

    it('never writes through a link the workspace put at a file name (a link to elsewhere stays untouched, the file is made in its place)', async () => {
      await hostFolders();
      await start({ ai: aiOptions() });
      await fakeProject('p1');
      const victim = path.join(dir, 'victim');
      await fsp.writeFile(victim, 'untouched');
      for (const name of ['opencode.json', 'opencode', 'opencode.tmp', 'opencode.json.tmp']) await fsp.symlink(victim, path.join(aiDir(), name));
      expect((await call('POST', '/control/projects/p1/start', { json: { ...START('p1'), ai: AI_START } })).status).toBe(200);
      expect(fs.readFileSync(victim, 'utf8')).toBe('untouched');
      for (const name of ['opencode.json', 'opencode']) expect(fs.lstatSync(path.join(aiDir(), name)).isFile(), name).toBe(true);
      expect(fs.readdirSync(aiDir()).sort()).toEqual(['ai.key', 'opencode', 'opencode.json']);
    });

    it('many starts with ai at once: every answer 200, the files whole, no temp file left', async () => {
      await hostFolders();
      await start({ ai: aiOptions(), maxRunningProjects: 8 });
      const slugs = ['a1', 'b1', 'c1', 'd1', 'e1', 'f1'];
      for (const s of slugs) await fakeProject(s);
      const answers = await Promise.all(slugs.map((s, i) => call('POST', `/control/projects/${s}/start`, { json: { ...START(s), ai: { ...AI_START, model: i % 2 ? 'gemini-3-pro-preview' : 'gemini-3.8-flash' } } })));
      expect(answers.map((a) => a.status)).toEqual(slugs.map(() => 200));
      expect(fs.readdirSync(aiDir()).sort()).toEqual(['ai.key', 'opencode', 'opencode.json']);
      expect(() => JSON.parse(fs.readFileSync(path.join(aiDir(), 'opencode.json'), 'utf8'))).not.toThrow();
    });

    it('a bad ai in the start options → 400 bad-request; nothing is written, nothing starts', async () => {
      await hostFolders();
      await start({ ai: aiOptions() });
      const root = await fakeProject('p1');
      for (const ai of [{ ...AI_START, model: 'x' }, { ...AI_START, thinking: 'minimal' }, { ...AI_START, contextTokens: 1 }]) {
        const r = await call('POST', '/control/projects/p1/start', { json: { ...START('p1'), ai } });
        expect(r.status, JSON.stringify(ai)).toBe(400);
        expect(r.json.code).toBe('bad-request');
        expect(r.json.error).toMatch(/invalid start options: ai/);
      }
      expect(fs.existsSync(path.join(root, 'fake-spec.json'))).toBe(false);
      expect(fs.readdirSync(aiDir())).toEqual(['ai.key']);
    });

    it('shutdown closes the forwarder', async () => {
      await hostFolders();
      await start({ ai: aiOptions() });
      const port = sup!.aiPort!;
      await sup!.close();
      sup = null;
      await expect(throughForwarder(port)).rejects.toThrow(/ECONNREFUSED/);
    });

    it('a listener that cannot open (the port taken) closes the forwarder it started', async () => {
      await hostFolders();
      const taken = http.createServer();
      await new Promise<void>((r) => taken.listen(0, '127.0.0.1', r));
      // a port that was free a moment ago, for the forwarder
      const probe = net.createServer();
      await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
      const fwdPort = (probe.address() as net.AddressInfo).port;
      await new Promise<void>((r) => probe.close(() => r()));
      try {
        const port = (taken.address() as net.AddressInfo).port;
        await expect(start({ port, ai: aiOptions({ listen: { host: '127.0.0.1', port: fwdPort } }) })).rejects.toThrow(/EADDRINUSE/);
        sup = null;
        await expect(throughForwarder(fwdPort)).rejects.toThrow(/ECONNREFUSED/);
      } finally {
        taken.close();
      }
    });
  });

  describe('shutdown', () => {
    it('POST /control/shutdown answers, stops every project server and closes', async () => {
      let shut = false;
      await start({ onShutdown: () => (shut = true) });
      const a = await fakeProject('a1');
      const b = await fakeProject('b1');
      await call('POST', '/control/projects/a1/start', { json: START('a1') });
      await call('POST', '/control/projects/b1/start', { json: START('b1') });
      const pids = [a, b].map((r) => Number(fs.readFileSync(path.join(r, 'fake-pid'), 'utf8')));
      expect((await call('POST', '/control/shutdown')).status).toBe(200);
      await sup!.closed;
      expect(shut).toBe(true);
      expect(pids.filter(pidAlive)).toEqual([]);
    });
  });
});

describe('(agent compiles) diskFolderName: the name the disk state is written through (every OS: a pure rule)', () => {
  it('Linux: the open folder (/proc/self/fd/<fd>), never its path; elsewhere (macOS: halugraph-cloud dev only) the path', () => {
    expect(diskFolderName('linux', 23, '/tmp/hlg-disk-AbC123')).toBe('/proc/self/fd/23');
    expect(diskFolderName('darwin', 23, '/tmp/hlg-disk-AbC123')).toBe('/tmp/hlg-disk-AbC123');
    expect(diskFolderName('win32', 4, 'C:\\Temp\\hlg-disk-AbC123')).toBe('C:\\Temp\\hlg-disk-AbC123');
  });
});
