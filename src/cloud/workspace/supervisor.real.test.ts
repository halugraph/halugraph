/**
 * The supervisor with REAL project servers (`project-server` → `startServer` in hosted mode), in temp homes:
 * the proxy and WebSockets into a real server, the terminal token, activity, git, a bundle / pull round trip
 * against a bare repository, the 409 of a project started from a terminal, and no process left behind.
 *
 * The children are started through a launcher that runs this folder's entry points from the sources (tsx), so
 * the test does not depend on the gateway's `src/cloud/cli.ts`; `cloudCommand` itself is covered in
 * src/cloud/entry.test.ts. Linux / macOS only: cloud mode is Linux-only (spec §13).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { pidAlive } from '../../server/terminal/killTree';
import { forceKill, removeTree, spawnNodeWatched } from '../../server/testSpawn';
import { readAgentFilesRecord } from './agentFiles';
import { WORKSPACE_KEY_HEADER } from './protocol';
import type { CommandFor } from './runner';
import { startSupervisor, type RunningSupervisor } from './supervisor';

/** `hosted.localPreviewBaseUrl`: the project server's own preview listener (spec §13.7 Preview access), set by it alone. */
const LOCAL_PREVIEW = expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/preview\/$/);
const POSIX = process.platform !== 'win32';
const LINUX = process.platform === 'linux';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const TSX_API = pathToFileURL(path.join(REPO, 'node_modules', 'tsx', 'dist', 'esm', 'api', 'index.mjs')).href;
const PROJECT_SERVER_TS = pathToFileURL(path.join(REPO, 'src', 'cloud', 'workspace', 'projectServer.ts')).href;
const KEY = 'r'.repeat(43);
const ORIGIN = 'http://hlg.localhost:8080';

let dir: string;
let home: string;
let sup: RunningSupervisor | null = null;

function env(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    LANG: 'C.UTF-8',
    HOME: home,
    HALUGRAPH_HOME: path.join(home, '.halugraph'),
    SHELL: '/bin/sh',
  };
}

async function launcher(): Promise<CommandFor> {
  const file = path.join(dir, 'launch.mjs');
  await fsp.writeFile(file, `import { register } from ${JSON.stringify(TSX_API)};\nregister();\nconst m = await import(${JSON.stringify(PROJECT_SERVER_TS)});\nprocess.exitCode = await m.runProjectServer(process.argv.slice(3));\n`);
  return (sub) => ({ command: process.execPath, args: [file, ...sub], env: {} });
}

const START = (slug: string) => ({
  hosted: {
    publicUrl: `${ORIGIN}/artist/${slug}/`,
    basePath: `/artist/${slug}`,
    storageScope: '42.abcdefabcdef',
    login: 'artist',
    project: slug,
    dashboardUrl: `${ORIGIN}/artist/`,
    signInUrl: `${ORIGIN}/_/auth/login`,
    version: '0.1.0',
  },
  previewBaseUrl: 'http://abcdefghijklmnop.hlgpv.localhost:8080/preview/',
  publicOrigin: ORIGIN,
  maxAttachmentMb: 50,
  codexSandbox: 'none',
});

function call(method: string, urlPath: string, o: { json?: unknown; body?: Buffer; headers?: Record<string, string> } = {}): Promise<{ status: number; body: Buffer; json: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { [WORKSPACE_KEY_HEADER]: KEY, ...(o.headers ?? {}) };
    let payload: Buffer | undefined = o.body;
    if (o.json !== undefined) {
      payload = Buffer.from(JSON.stringify(o.json));
      headers['content-type'] = 'application/json';
    }
    if (payload) headers['content-length'] = String(payload.length);
    const req = http.request({ host: '127.0.0.1', port: sup!.port, method, path: urlPath, headers, agent: false }, (res) => {
      const c: Buffer[] = [];
      res.on('data', (d: Buffer) => c.push(d));
      res.on('end', () => {
        const body = Buffer.concat(c);
        let json: unknown = null;
        try {
          json = JSON.parse(body.toString());
        } catch {
          // not JSON
        }
        resolve({ status: res.statusCode ?? 0, body, json });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

/** Pids of processes whose command line mentions `dir` or whose working folder is inside it (Linux /proc). */
function leftovers(): number[] {
  if (!LINUX) return [];
  const out: number[] = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      const cmd = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8');
      const cwd = fs.readlinkSync(`/proc/${name}/cwd`);
      if (cmd.includes(dir) || cwd.startsWith(dir)) out.push(Number(name));
    } catch {
      // gone, or not ours
    }
  }
  return out;
}

async function waitFor(check: () => boolean | Promise<boolean>, ms = 10_000): Promise<boolean> {
  for (let t = 0; t < ms; t += 100) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return check();
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: { ...env(), GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' }).trim();
}

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg sv real-'));
  home = path.join(dir, 'home');
  sup = await startSupervisor({ home, host: '127.0.0.1', port: 0, key: KEY, identity: { id: 42, login: 'artist', name: 'An Artist' }, env: env(), command: await launcher(), log: () => undefined });
});
afterEach(async () => {
  await sup?.close();
  sup = null;
  for (const pid of leftovers()) forceKill(pid);
  await removeTree(dir);
});

describe.skipIf(!POSIX)('supervisor with real project servers (cloud mode is Linux-only, spec §13)', () => {
  it('starts a hosted project server; the API, the WebSocket and the terminal token work through the proxy', async () => {
    expect((await call('POST', '/control/projects', { json: { slug: 'my-synth', name: 'My Synth' } })).status).toBe(200);
    const started = await call('POST', '/control/projects/my-synth/start', { json: START('my-synth') });
    expect(started.status).toBe(200);
    const token: string = started.json.terminalToken;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const info = await call('GET', '/p/my-synth/api/project', { headers: { origin: ORIGIN } });
    expect(info.status).toBe(200);
    expect(info.json.root).toBe(fs.realpathSync(path.join(home, 'projects', 'my-synth')));
    // the supervisor's hosted info, plus what only the project server knows: its own preview listener (spec §13.7)
    expect(info.json.hosted).toEqual({ ...START('my-synth').hosted, localPreviewBaseUrl: LOCAL_PREVIEW });
    expect(info.json.previewBaseUrl).toBe(START('my-synth').previewBaseUrl);
    expect(info.json.url).toBe(`http://127.0.0.1:${started.json.port}/`);
    // a foreign Origin is still refused by the project server itself
    expect((await call('GET', '/p/my-synth/api/project', { headers: { origin: 'http://evil.localhost' } })).status).toBe(403);

    // the terminal routes need the token (spec §11)
    expect((await call('GET', '/p/my-synth/api/terminals', { headers: { origin: ORIGIN } })).status).toBe(403);
    const list = await call('GET', '/p/my-synth/api/terminals', { headers: { origin: ORIGIN, 'x-halugraph-terminal-token': token } });
    expect(list.status).toBe(200);
    expect(list.json).toEqual({ terminals: [] });

    // the UI's WebSocket through the supervisor
    const ws = new WebSocket(`ws://127.0.0.1:${sup!.port}/p/my-synth/ws`, { headers: { [WORKSPACE_KEY_HEADER]: KEY, origin: ORIGIN } });
    const first = await new Promise<{ type: string }>((resolve, reject) => {
      ws.once('message', (d) => resolve(JSON.parse(String(d))));
      ws.once('error', reject);
    });
    expect(first.type).toBe('state');
    ws.close();
    // without the key the upgrade never reaches the project server
    const refused = new WebSocket(`ws://127.0.0.1:${sup!.port}/p/my-synth/ws`, { headers: { origin: ORIGIN } });
    const status = await new Promise<number>((resolve) => {
      refused.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      refused.once('error', () => resolve(-1));
    });
    expect(status).toBe(403);
  });

  it('a terminal and everything else end with the project server (ps)', async () => {
    await call('POST', '/control/projects', { json: { slug: 'term' } });
    const started = await call('POST', '/control/projects/term/start', { json: START('term') });
    const headers = { origin: ORIGIN, 'x-halugraph-terminal-token': started.json.terminalToken as string };
    const created = await call('POST', '/p/term/api/terminals', { json: { cols: 80, rows: 24 }, headers });
    expect(created.status, JSON.stringify(created.json)).toBe(200); // a PTY backend is always there (node-pty, else the python helper)
    const before = leftovers();
    expect(before.length).toBeGreaterThanOrEqual(2); // the project server and its shell
    expect((await call('POST', '/control/projects/term/stop')).status).toBe(200);
    if (LINUX) expect(await waitFor(() => before.every((p) => !pidAlive(p)))).toBe(true);
  });

  it('activity and git come from the project server', async () => {
    await call('POST', '/control/projects', { json: { slug: 'act' } });
    await call('POST', '/control/projects/act/start', { json: START('act') });
    const a = await call('GET', '/control/activity');
    expect(a.status).toBe(200);
    expect(a.json.projects).toEqual([{ slug: 'act', activity: { lastIoAt: null, lastAgentActivityAt: null, compileActive: false, uiClients: 0 } }]);
    const g = await call('GET', '/control/projects/act/git');
    expect(g.status).toBe(200);
    expect(g.json).toMatchObject({ branch: git(path.join(home, 'projects', 'act'), 'rev-parse', '--abbrev-ref', 'HEAD'), nested: false });
  });

  it('bundle and pull round trip against a bare repository (spec §13.8)', async () => {
    await call('POST', '/control/projects', { json: { slug: 'sync' } });
    const root = path.join(home, 'projects', 'sync');
    const branch = git(root, 'rev-parse', '--abbrev-ref', 'HEAD');
    // "GitHub": a bare repository that receives the project's bundle
    const bare = path.join(dir, 'remote.git');
    git(dir, 'init', '--bare', '--quiet', bare);
    const b = await call('POST', '/control/projects/sync/bundle', { json: { branch } });
    expect(b.status).toBe(200);
    const pushed = path.join(dir, 'push.bundle');
    await fsp.writeFile(pushed, b.body);
    git(bare, '-c', 'transfer.fsckObjects=true', 'fetch', '--quiet', pushed, `refs/heads/${branch}:refs/heads/${branch}`);
    expect(git(bare, 'rev-parse', `refs/heads/${branch}`)).toBe(git(root, 'rev-parse', 'HEAD'));

    // someone else moves the remote ahead
    const other = path.join(dir, 'other clone');
    git(dir, 'clone', '--quiet', '--branch', branch, bare, other);
    git(other, 'config', 'user.name', 'Other');
    git(other, 'config', 'user.email', 'other@example.invalid');
    await fsp.writeFile(path.join(other, 'NOTES.md'), 'from elsewhere\n');
    await fsp.mkdir(path.join(other, '.opencode', 'plugin'), { recursive: true });
    await fsp.writeFile(path.join(other, '.opencode', 'plugin', 'x.js'), 'export default 1;\n');
    git(other, 'add', 'NOTES.md', '.opencode');
    git(other, 'commit', '--quiet', '-m', 'remote change');
    git(other, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`);
    const remoteHead = git(bare, 'rev-parse', `refs/heads/${branch}`);

    // pull: the remote's bundle into the running project server
    await call('POST', '/control/projects/sync/start', { json: START('sync') });
    const pulled = path.join(dir, 'pull.bundle');
    git(bare, 'bundle', 'create', '--quiet', pulled, `refs/heads/${branch}`);
    const r = await call('POST', `/control/projects/sync/pull?branch=${encodeURIComponent(branch)}`, { body: await fsp.readFile(pulled), headers: { 'content-type': 'application/x-git-bundle' } });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ merged: true, fastForward: true, head: remoteHead });
    expect(git(root, 'rev-parse', 'HEAD')).toBe(remoteHead);
    expect(fs.readFileSync(path.join(root, 'NOTES.md'), 'utf8')).toBe('from elsewhere\n');
    // *(auto start)* somebody else's agent file came with it: noted, so that halugraph AI does not start on it by itself
    expect(await readAgentFilesRecord(root)).toEqual({ changed: ['.opencode/plugin/x.js'], count: 1, source: 'pull' });

    // tracking after a push
    expect((await call('POST', '/control/projects/sync/tracking', { json: { branch, sha: remoteHead } })).status).toBe(200);
    expect(git(root, 'rev-parse', `refs/remotes/github/${branch}`)).toBe(remoteHead);
  });

  it('auth: password — push "workspace" reaches the project server: hosted.push is published and the user names the remote (spec §13.8)', async () => {
    await call('POST', '/control/projects', { json: { slug: 'own-push' } });
    const opts = START('own-push');
    const started = await call('POST', '/control/projects/own-push/start', { json: { ...opts, hosted: { ...opts.hosted, push: 'workspace' }, push: 'workspace' } });
    expect(started.status, JSON.stringify(started.json)).toBe(200);
    const info = await call('GET', '/p/own-push/api/project', { headers: { origin: ORIGIN } });
    expect(info.json.hosted).toEqual({ ...opts.hosted, push: 'workspace', localPreviewBaseUrl: LOCAL_PREVIEW });
    // in gateway mode this is 409 no-target ("remotes are added in local mode only"); here the project server adds it
    const bare = path.join(dir, 'own remote.git');
    git(dir, 'init', '--bare', '--quiet', bare);
    const added = await call('POST', '/p/own-push/api/git/remote', { json: { url: bare }, headers: { origin: ORIGIN } });
    expect(added.status, JSON.stringify(added.json)).toBe(200);
    expect(added.json).toMatchObject({ remote: 'origin' });
    // auth: github (no push field): the gateway's mode, as before
    await call('POST', '/control/projects', { json: { slug: 'app-push' } });
    expect((await call('POST', '/control/projects/app-push/start', { json: START('app-push') })).status).toBe(200);
    expect((await call('GET', '/p/app-push/api/project', { headers: { origin: ORIGIN } })).json.hosted).toEqual({ ...START('app-push').hosted, localPreviewBaseUrl: LOCAL_PREVIEW });
    const refused = await call('POST', '/p/app-push/api/git/remote', { json: { url: bare }, headers: { origin: ORIGIN } });
    expect(refused.status).toBe(409);
    expect(refused.json.code).toBe('no-target');
  });

  it('409 for a project already running from a terminal, naming its pid', async () => {
    await call('POST', '/control/projects', { json: { slug: 'busy' } });
    const root = path.join(home, 'projects', 'busy');
    const cli = spawnNodeWatched(['--import', 'tsx', path.join(REPO, 'src', 'server', 'cli.ts'), root, '--port', '0', '--no-open', '--no-terminal'], { cwd: REPO, env: { ...env(), HALUGRAPH_HOME: path.join(home, '.halugraph') } });
    try {
      let out = '';
      cli.stdout!.on('data', (d: Buffer) => (out += d.toString()));
      expect(await waitFor(() => out.includes('listening on'), 60_000)).toBe(true);
      const r = await call('POST', '/control/projects/busy/start', { json: START('busy') });
      expect(r.status).toBe(409);
      expect(r.json).toMatchObject({ code: 'running-elsewhere', pid: cli.pid });
      expect(r.json.error).toBe(`already running from a terminal (pid ${cli.pid}) — stop it with \`halugraph stop ~/projects/busy\``);
    } finally {
      forceKill(cli);
    }
  });

  it('rename and trash stop a running project server first; the renamed project starts again', async () => {
    await call('POST', '/control/projects', { json: { slug: 'old-name', name: 'Kept Name' } });
    const first = await call('POST', '/control/projects/old-name/start', { json: START('old-name') });
    expect(first.status).toBe(200);
    const renamed = await call('POST', '/control/projects/old-name/rename', { json: { to: 'new-name' } });
    expect(renamed.json).toEqual({ slug: 'new-name', name: 'Kept Name', running: false });
    expect((await call('GET', '/p/old-name/api/project', { headers: { origin: ORIGIN } })).status).toBe(503);
    const again = await call('POST', '/control/projects/new-name/start', { json: START('new-name') });
    expect(again.status).toBe(200);
    expect((await call('GET', '/p/new-name/api/project', { headers: { origin: ORIGIN } })).json.root).toBe(fs.realpathSync(path.join(home, 'projects', 'new-name')));
    const before = leftovers();
    const trashed = await call('POST', '/control/projects/new-name/trash');
    expect(trashed.json.trashedAs).toMatch(/^new-name-\d{8}T\d{6}Z$/);
    if (LINUX) expect(await waitFor(() => before.every((p) => !pidAlive(p)))).toBe(true);
    expect((await call('GET', '/control/projects')).json).toEqual({ projects: [] });
  });

  it('closing the supervisor stops every project server; nothing is left running', async () => {
    for (const s of ['one', 'two']) {
      await call('POST', '/control/projects', { json: { slug: s } });
      expect((await call('POST', `/control/projects/${s}/start`, { json: START(s) })).status).toBe(200);
    }
    if (LINUX) expect(leftovers().length).toBeGreaterThanOrEqual(2);
    await sup!.close();
    sup = null;
    if (LINUX) expect(await waitFor(() => leftovers().length === 0)).toBe(true);
  });
});

