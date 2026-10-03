import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pipePath } from './platform';
import {
  SOCKET_PATH_LIMIT,
  chooseSocketPath,
  detectRunningInstance,
  instanceFile,
  isAlive,
  isLocalAddress,
  isLocalUrl,
  listInstances,
  liveInstancesUnder,
  readInstance,
  register,
  registryDir,
  registryFile,
  removeInstance,
  sameRoot,
  unixSocketPath,
  unregister,
  writeInstance,
  type InstanceInfo,
} from './instance';

const tmpDirs: string[] = [];
const servers: http.Server[] = [];
async function tmp(prefix = 'hlg-inst-'): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

const savedHome = process.env.HALUGRAPH_HOME;
beforeEach(async () => {
  process.env.HALUGRAPH_HOME = await tmp('hlg-inst-home-');
});
afterAll(async () => {
  if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
  else process.env.HALUGRAPH_HOME = savedHome;
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
  await Promise.all(tmpDirs.map((d) => fsp.rm(d, { recursive: true, force: true })));
});

const sha = (s: string) => createHash('sha1').update(s).digest('hex');

/** A fake halugraph server answering GET /api/project. */
async function fakeServer(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

function projectServer(root: string): Promise<string> {
  return fakeServer((req, res) => {
    if (req.url === '/api/project') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ root, pid: process.pid }));
    } else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
}

/** Port that nothing listens on (bound once, then released). */
async function closedPortUrl(): Promise<string> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}/`;
}

/** Pid of a process that has exited. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '']);
  const pid = child.pid!;
  await new Promise((resolve) => child.on('exit', resolve));
  return pid;
}

function info(root: string, url: string, pid = process.pid): InstanceInfo {
  const u = new URL(url);
  return { pid, root, url, host: u.hostname, port: Number(u.port), previewPort: Number(u.port) + 1, socket: chooseSocketPath(root), version: '0.1.0', startedAt: '2026-09-28T18:00:00.000Z' };
}

describe('chooseSocketPath', () => {
  // roots are resolved first: on Windows "/home/…" becomes "C:\\home\\…", so expectations resolve too
  it('uses util/halugraph.sock for short roots', () => {
    const root = '/home/artist/projects/synth';
    expect(chooseSocketPath(root, 'linux')).toBe(path.join(path.resolve(root), 'util', 'halugraph.sock'));
    expect(unixSocketPath(root)).toBe(chooseSocketPath(root, 'darwin'));
  });

  it('falls back to a hashed tmp path when the socket path is longer than 100 bytes', () => {
    expect(SOCKET_PATH_LIMIT).toBe(100);
    const suffix = path.join('util', 'halugraph.sock');
    const base = path.resolve('/'); // "/" (POSIX) or "C:\\" (Windows)
    const exact = base + 'a'.repeat(100 - base.length - 1 - suffix.length); // base + "aaa…" + sep + suffix = 100 bytes
    expect(Buffer.byteLength(path.join(exact, suffix))).toBe(100);
    expect(chooseSocketPath(exact, 'linux')).toBe(path.join(exact, suffix));
    const longer = exact + 'b';
    expect(chooseSocketPath(longer, 'linux')).toBe(path.join(os.tmpdir(), `halugraph-${sha(longer).slice(0, 12)}.sock`));
  });

  it('counts bytes, not characters (unicode roots)', () => {
    const root = path.resolve('/' + 'ü'.repeat(45)); // 45 chars, 90 bytes
    expect(root.length + 20).toBeLessThan(100);
    expect(chooseSocketPath(root, 'linux')).toBe(path.join(os.tmpdir(), `halugraph-${sha(root).slice(0, 12)}.sock`));
  });

  it('is stable for equivalent spellings of the root', () => {
    const long = '/x'.repeat(60);
    expect(chooseSocketPath(long + '/', 'linux')).toBe(chooseSocketPath(long, 'linux'));
  });

  it('(M4) Windows: the named pipe of the root, whatever its length (no 100-byte rule), any letter case', () => {
    const root = path.resolve('/home/artist/projects/synth');
    expect(chooseSocketPath(root, 'win32')).toBe(pipePath(root));
    expect(chooseSocketPath(root, 'win32')).toMatch(/^\\\\\.\\pipe\\halugraph-[0-9a-f]{12}$/);
    const long = path.resolve('/' + 'x'.repeat(200));
    expect(chooseSocketPath(long, 'win32')).toBe(pipePath(long));
    expect(chooseSocketPath(long, 'win32').length).toBeLessThan(40);
    expect(chooseSocketPath('C:\\Art\\Synth', 'win32')).toBe(chooseSocketPath('c:\\art\\synth\\', 'win32'));
  });

  it('defaults to this platform', () => {
    const root = path.resolve('/home/artist/p');
    expect(chooseSocketPath(root)).toBe(chooseSocketPath(root, process.platform));
  });
});

describe('sameRoot', () => {
  it('POSIX: letter case matters, trailing slashes and dot segments do not', () => {
    expect(sameRoot('/home/a/Synth', '/home/a/Synth/', 'linux')).toBe(true);
    expect(sameRoot('/home/a/x/../Synth', '/home/a/Synth', 'linux')).toBe(true);
    expect(sameRoot('/nonexistent-hlg/Synth', '/nonexistent-hlg/synth', 'linux')).toBe(false);
  });

  it('(M4) Windows: one folder, however its letters and separators are spelled', () => {
    expect(sameRoot('C:\\Users\\Artist\\Synth ✨', 'c:/users/artist/SYNTH ✨/', 'win32')).toBe(true);
    expect(sameRoot('C:\\Users\\Artist\\Synth', 'C:\\Users\\Artist\\Other', 'win32')).toBe(false);
  });
});

describe('instance.json', () => {
  it('writes and reads util/instance.json', async () => {
    const root = await tmp('hlg inst ü-');
    const i = info(root, 'http://127.0.0.1:4747/');
    expect(instanceFile(root)).toBe(path.join(root, 'util', 'instance.json'));
    expect(await readInstance(root)).toBeNull();
    await writeInstance(i);
    expect(await readInstance(root)).toEqual(i);
    expect(JSON.parse(await fsp.readFile(instanceFile(root), 'utf8'))).toEqual(i);
  });

  it('instance.json from an older server (no previewPort) reads as previewPort null', async () => {
    const root = await tmp();
    const { previewPort: _, ...old } = info(root, 'http://127.0.0.1:4747/');
    await fsp.mkdir(path.join(root, 'util'));
    await fsp.writeFile(instanceFile(root), JSON.stringify(old));
    expect(await readInstance(root)).toEqual({ ...old, previewPort: null });
  });

  it.each(['', 'not json', '[]', '42', '{"pid":"1","root":"/x","url":"http://x/"}', '{"pid":1,"url":"http://x/"}', '{"pid":1,"root":"/x"}'])('ignores malformed content %j', async (content) => {
    const root = await tmp();
    await fsp.mkdir(path.join(root, 'util'));
    await fsp.writeFile(instanceFile(root), content);
    expect(await readInstance(root)).toBeNull();
  });

  it('removeInstance deletes instance.json and the project socket, and tolerates missing files', async () => {
    const root = await tmp();
    await writeInstance(info(root, 'http://127.0.0.1:1/'));
    // on Windows the agent socket is a pipe (nothing to delete), but a socket file a WSL run of the same
    // folder left behind still goes
    const sock = unixSocketPath(root);
    await fsp.writeFile(sock, '');
    await removeInstance(root);
    expect(fs.existsSync(instanceFile(root))).toBe(false);
    expect(fs.existsSync(sock)).toBe(false);
    await removeInstance(root);
  });

  it('removeInstance never deletes a foreign path named in instance.json', async () => {
    const root = await tmp();
    const victim = path.join(await tmp(), 'precious.txt');
    await fsp.writeFile(victim, 'keep me');
    await writeInstance({ ...info(root, 'http://127.0.0.1:1/'), socket: victim });
    await removeInstance(root);
    expect(fs.existsSync(victim)).toBe(true);
  });

  it('removeInstance also removes the long-path tmp socket', async () => {
    const base = await tmp();
    const root = path.join(base, 'x'.repeat(110));
    await fsp.mkdir(root);
    const sock = unixSocketPath(root);
    expect(path.dirname(sock)).toBe(os.tmpdir());
    await fsp.writeFile(sock, '');
    await removeInstance(root);
    expect(fs.existsSync(sock)).toBe(false);
  });
});

describe('isAlive', () => {
  it('true when the pid lives and the url answers with the same root', async () => {
    const root = await tmp();
    const url = await projectServer(root);
    expect(await isAlive(info(root, url))).toBe(true);
    expect(await isAlive(info(root, url.replace(/\/$/, '')))).toBe(true);
  });

  it('false for a dead pid even when something answers', async () => {
    const root = await tmp();
    const url = await projectServer(root);
    expect(await isAlive(info(root, url, await deadPid()))).toBe(false);
  });

  it('false when the url does not answer', async () => {
    const root = await tmp();
    expect(await isAlive(info(root, await closedPortUrl()))).toBe(false);
  });

  it('false when the server belongs to another project', async () => {
    const root = await tmp();
    const url = await projectServer(await tmp());
    expect(await isAlive(info(root, url))).toBe(false);
  });

  it.each([
    ['500', (_: http.IncomingMessage, res: http.ServerResponse) => ((res.statusCode = 500), res.end('{}'))],
    ['not json', (_: http.IncomingMessage, res: http.ServerResponse) => res.end('<html>')],
    ['json without root', (_: http.IncomingMessage, res: http.ServerResponse) => res.end('{"x":1}')],
  ])('false when the answer is %s', async (_label, handler) => {
    const root = await tmp();
    expect(await isAlive(info(root, await fakeServer(handler)))).toBe(false);
  });

  it('gives up after the timeout when the server hangs', async () => {
    const root = await tmp();
    const url = await fakeServer(() => undefined); // never answers
    // measured against a control timer of the same 200 ms on the same event loop: a busy machine delays both
    // (a wall-clock bound failed at 2 s under a parallel Windows e2e run); ignoring the option (default 1 s) does not
    const control = new Promise<number>((r) => setTimeout(() => r(Date.now()), 200));
    expect(await isAlive(info(root, url), { timeoutMs: 200 })).toBe(false);
    expect(Date.now() - (await control)).toBeLessThan(600);
  });

  it.runIf(process.platform === 'win32')('(M4, Windows only: case-insensitive file names) accepts the root in another letter case', async () => {
    const root = await tmp('hlg-inst-Case-');
    const url = await projectServer(root);
    expect(await isAlive(info(root.toUpperCase(), url))).toBe(true);
    expect(await isAlive(info(root.toLowerCase(), url))).toBe(true);
  });

  it('accepts an equivalent root spelling (symlink)', async () => {
    const real = await tmp();
    const link = path.join(await tmp(), 'link');
    await fsp.symlink(real, link);
    const url = await projectServer(real);
    expect(await isAlive(info(link, url))).toBe(true);
  });

  it.each([
    { pid: 0 },
    { pid: -1 },
    { pid: 1.5 },
    { pid: Number.NaN },
    { url: 'not a url' },
    { url: 'ftp://127.0.0.1/' },
  ])('false for invalid info %j', async (patch) => {
    const root = await tmp();
    const url = await projectServer(root);
    expect(await isAlive({ ...info(root, url), ...patch } as InstanceInfo)).toBe(false);
  });
});

describe('local-only liveness probes (a committed instance.json must never make halugraph contact another host)', () => {
  it.each([
    ['127.0.0.1', true],
    ['127.3.4.5', true],
    ['0.0.0.0', true],
    ['::1', true],
    ['[::1]', true],
    ['::', true],
    ['::ffff:127.0.0.1', true],
    ['::ffff:7f00:1', true],
    ['8.8.8.8', false],
    ['10.255.255.1', false],
    ['::ffff:8.8.8.8', false],
    ['2001:4860:4860::8888', false],
    ['localhost', false], // a name, not an address
    ['', false],
    ['not an ip', false],
  ])('isLocalAddress(%j) → %s', (address, expected) => {
    expect(isLocalAddress(address)).toBe(expected);
  });

  it('isLocalAddress accepts the addresses of this machine\'s interfaces', () => {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list ?? []) expect(isLocalAddress(a.address), a.address).toBe(true);
    }
  });

  it.each([
    ['http://127.0.0.1:4747/', true],
    ['http://localhost:4747/', true],
    ['http://LOCALHOST:4747/', true],
    ['http://[::1]:4747/', true],
    ['http://2130706433:4747/', true], // 127.0.0.1 spelled as a number
    ['http://0x7f.1:4747/', true],
    ['http://[0:0:0:0:0:0:0:1]:4747/', true],
    ['http://example.com:4747/', false],
    ['http://evil.localhost:4747/', false],
    ['http://localhost.:4747/', false],
    ['http://8.8.8.8:4747/', false],
    ['http://[2001:db8::1]:4747/', false],
    ['http://attacker.example:80/', false],
  ])('isLocalUrl(%j) → %s', async (url, expected) => {
    expect(await isLocalUrl(new URL(url))).toBe(expected);
  });

  it('isAlive never sends a request to a remote url, even for a live pid and a matching root', async () => {
    const root = await tmp();
    const calls: string[] = [];
    const spy = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ root }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    for (const url of ['http://example.com:4747/', 'http://8.8.8.8:4747/', 'http://[2001:db8::1]:4747/', 'https://attacker.example/']) {
      expect(await isAlive({ ...info(root, 'http://127.0.0.1:1/', 1), url }, { fetch: spy }), url).toBe(false);
    }
    expect(calls).toEqual([]);
    // the same spy is used for a local url (so the assertion above is meaningful)
    expect(await isAlive(info(root, 'http://127.0.0.1:1/'), { fetch: spy })).toBe(true);
    expect(calls).toEqual(['http://127.0.0.1:1/api/project']);
  });

  it('a committed instance.json pointing at a remote host counts as stale: removed, no exit 3', async () => {
    const root = await tmp();
    const calls: string[] = [];
    const spy = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ root }), { status: 200 });
    }) as typeof fetch;
    await writeInstance({ ...info(root, 'http://127.0.0.1:1/', 1), url: 'http://halugraph.attacker.example:4747/' });
    expect(await detectRunningInstance(root, { fetch: spy })).toEqual({ running: null, stale: true });
    expect(fs.existsSync(instanceFile(root))).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe('detectRunningInstance', () => {
  it('none → nothing to do', async () => {
    const root = await tmp();
    expect(await detectRunningInstance(root)).toEqual({ running: null, stale: false });
  });

  it('stale → removes instance.json and socket', async () => {
    const root = await tmp();
    await writeInstance(info(root, await closedPortUrl(), await deadPid()));
    await fsp.writeFile(unixSocketPath(root), '');
    expect(await detectRunningInstance(root)).toEqual({ running: null, stale: true });
    expect(fs.existsSync(instanceFile(root))).toBe(false);
    expect(fs.existsSync(unixSocketPath(root))).toBe(false);
  });

  it('malformed instance.json counts as stale', async () => {
    const root = await tmp();
    await fsp.mkdir(path.join(root, 'util'));
    await fsp.writeFile(instanceFile(root), '{broken');
    expect(await detectRunningInstance(root)).toEqual({ running: null, stale: true });
    expect(fs.existsSync(instanceFile(root))).toBe(false);
  });

  it('running → returns the info and touches nothing', async () => {
    const root = await tmp();
    const i = info(root, await projectServer(root));
    await writeInstance(i);
    expect(await detectRunningInstance(root)).toEqual({ running: i, stale: false });
    expect(fs.existsSync(instanceFile(root))).toBe(true);
  });
});

describe('registry', () => {
  it('lives in $HALUGRAPH_HOME/instances (default ~/.halugraph)', () => {
    expect(registryDir()).toBe(path.join(process.env.HALUGRAPH_HOME!, 'instances'));
    const saved = process.env.HALUGRAPH_HOME;
    delete process.env.HALUGRAPH_HOME;
    try {
      expect(registryDir()).toBe(path.join(os.homedir(), '.halugraph', 'instances'));
    } finally {
      process.env.HALUGRAPH_HOME = saved;
    }
    expect(registryFile('/some/root')).toBe(path.join(registryDir(), `${sha(path.resolve('/some/root')).slice(0, 16)}.json`));
  });

  it('register / unregister', async () => {
    const root = await tmp();
    const i = info(root, 'http://127.0.0.1:1/');
    await register(i);
    expect(JSON.parse(await fsp.readFile(registryFile(root), 'utf8'))).toEqual(i);
    await unregister(root, i.pid + 1); // someone else's registration → kept
    expect(fs.existsSync(registryFile(root))).toBe(true);
    await unregister(root, i.pid);
    expect(fs.existsSync(registryFile(root))).toBe(false);
    await unregister(root); // idempotent
    await register(i);
    await unregister(root);
    expect(fs.existsSync(registryFile(root))).toBe(false);
  });

  it('listInstances returns live instances sorted by root and prunes dead / malformed entries', async () => {
    const [a, b, dead] = await Promise.all([tmp('hlg-reg-b-'), tmp('hlg-reg-a-'), tmp('hlg-reg-dead-')]);
    const ia = info(a, await projectServer(a));
    const ib = info(b, await projectServer(b));
    const idead = info(dead, await closedPortUrl(), await deadPid());
    await Promise.all([register(ia), register(ib), register(idead)]);
    const junk = path.join(registryDir(), 'junk.json');
    await fsp.writeFile(junk, 'not json');
    await fsp.writeFile(path.join(registryDir(), 'README.txt'), 'not an entry');
    const live = await listInstances();
    expect(live).toEqual([ia, ib].sort((x, y) => (x.root < y.root ? -1 : 1)));
    expect(fs.existsSync(registryFile(dead))).toBe(false);
    expect(fs.existsSync(junk)).toBe(false);
    expect(fs.existsSync(path.join(registryDir(), 'README.txt'))).toBe(true);
  });

  it('listInstances with no registry folder → []', async () => {
    expect(await listInstances()).toEqual([]);
  });
});

describe('(installers) app: the folder the server runs from (spec §5.2)', () => {
  it('is written and read back; absent in files of older servers; a non-string is dropped', async () => {
    const root = await tmp('hlg-inst-app-');
    const i = { ...info(root, 'http://127.0.0.1:4747/'), app: '/home/ada/.local/share/halugraph/versions/0.1.0-1a4dd61' };
    await writeInstance(i);
    expect(await readInstance(root)).toEqual(i);
    const { app: _, ...old } = i;
    await fsp.writeFile(instanceFile(root), JSON.stringify(old));
    expect(await readInstance(root)).toEqual(old);
    expect('app' in (await readInstance(root))!).toBe(false);
    await fsp.writeFile(instanceFile(root), JSON.stringify({ ...old, app: 42 }));
    expect(await readInstance(root)).toEqual(old);
  });

  it('liveInstancesUnder: inside = app inside <dir> (canonical: a <B> behind a symbolic link matches); outside = the others, those without app included', async () => {
    const base = await tmp('hlg inst B ü-');
    const b = path.join(base, 'B');
    const appA = path.join(b, 'versions', '0.1.0-aaaaaaa');
    await fsp.mkdir(appA, { recursive: true });
    const link = path.join(base, 'B-link');
    await fsp.symlink(b, link);
    const [r1, r2, r3, r4] = await Promise.all([tmp('hlg-reg-1-'), tmp('hlg-reg-2-'), tmp('hlg-reg-3-'), tmp('hlg-reg-4-')]);
    const inB = { ...info(r1, await projectServer(r1)), app: appA };
    const viaLink = { ...info(r2, await projectServer(r2)), app: path.join(link, 'versions', '0.1.0-bbbbbbb') };
    const checkout = { ...info(r3, await projectServer(r3)), app: path.join(base, 'B-other') }; // a name that merely starts like <B>
    const older = info(r4, await projectServer(r4)); // no app
    await Promise.all([inB, viaLink, checkout, older].map((i) => register(i)));
    const res = await liveInstancesUnder(b);
    expect(res.inside.map((i) => i.root).sort()).toEqual([r1, r2].sort());
    expect(res.outside.map((i) => i.root).sort()).toEqual([r3, r4].sort());
    // the other way round: asked through the link
    expect((await liveInstancesUnder(link)).inside.map((i) => i.root).sort()).toEqual([r1, r2].sort());
  });

  it('liveInstancesUnder with nothing running → both empty', async () => {
    expect(await liveInstancesUnder(await tmp())).toEqual({ inside: [], outside: [] });
  });
});
