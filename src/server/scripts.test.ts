/**
 * The shipping pieces around the server: scripts/build.mjs (self-contained esbuild bundle),
 * bin/halugraph.js (bundle first, sources via tsx otherwise) and scripts/dev.mjs (server + Vite dev
 * server proxy). Everything runs as real processes in temp folders outside the repository, so a
 * bundle that silently needed node_modules would fail here.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import { TERMINAL_TOKEN_HEADER, TERMINAL_TOKEN_META } from '../shared/api';
import { HALUGRAPH_VERSION } from '../shared/version';
import { forceKill, removeTree, signalChild, spawnNodeWatched } from './testSpawn';

const WIN = process.platform === 'win32';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

let env: NodeJS.ProcessEnv;
const children: ChildProcess[] = [];
const groups: number[] = [];
beforeAll(async () => {
  const home = await tmp('hlg-scripts-home-');
  const cfg = path.join(home, 'gitconfig');
  await fsp.writeFile(cfg, '');
  env = { ...process.env, HALUGRAPH_HOME: path.join(home, 'hlghome'), GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: home, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
  for (const k of ['HALUGRAPH_PORT', 'HALUGRAPH_UI_DIR', 'HALUGRAPH_FROM_SOURCE', 'GIT_DIR', 'GIT_WORK_TREE']) delete env[k];
});
afterAll(async () => {
  for (const pid of groups) {
    try {
      process.kill(-pid, 'SIGKILL'); // the whole group: dev.mjs, the server and vite
    } catch {
      // already gone
    }
  }
  for (const c of children) if (c.exitCode === null && c.signalCode === null) forceKill(c); // Windows: taskkill /T (dev.mjs + server + vite)
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
});

interface Proc {
  child: ChildProcess;
  output: () => string;
  exit: Promise<number | null>;
}

/**
 * `detached`: own process group, so a test can signal the whole group like a terminal's Ctrl+C does
 * (POSIX). `signals`: Windows — its own console, so a real Ctrl+C reaches it and everything it spawned.
 */
function run(args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; detached?: boolean; signals?: boolean } = {}): Proc {
  // watched: a server (or dev.mjs with its server and vite) never outlives a killed runner (testSpawn.ts)
  const child = spawnNodeWatched(args, { cwd: opts.cwd ?? REPO, env: { ...env, ...opts.env }, detached: opts.detached ?? false, signals: opts.signals });
  children.push(child);
  if (opts.detached) groups.push(child.pid!);
  let out = '';
  child.stdout!.setEncoding('utf8').on('data', (d: string) => (out += d));
  child.stderr!.setEncoding('utf8').on('data', (d: string) => (out += d));
  return { child, output: () => out, exit: new Promise((r) => child.on('close', (code) => r(code))) };
}

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, ms: number, what: string | (() => string)): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined && v !== null && (v as unknown) !== false) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${typeof what === 'function' ? what() : what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function freePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise((r) => srv.close(r));
  return port;
}

// ---------------------------------------------------------------------------
// PTY packages (M5, spec §11): scripts/build.mjs ships @lydell/node-pty + all six platform packages
// ---------------------------------------------------------------------------

interface ShipResult {
  dir: string;
  shipped: { name: string; version: string; from: string }[];
  missing: { name: string; reason: string }[];
}
interface BuildModule {
  PTY_PACKAGES: string[];
  PTY_EXTERNALS: string[];
  serverBuildOptions(outdir: string): { external: string[] };
  ptyLockEntries(lock: unknown): Record<string, { version: string; integrity: string | null }>;
  integrityMatches(bytes: Buffer, integrity: string | null): boolean;
  skipPtyFile(rel: string): boolean;
  untarPackage(tgz: Buffer): { path: string; mode: number; data: Buffer }[];
  fetchTarball(name: string, entry: { version: string; integrity: string | null }, cacheDir: string, pack?: (name: string, version: string, dir: string) => unknown): Promise<Buffer>;
  ptyShipProblems(outdir: string, lock?: unknown): string[];
  shipPty(outdir: string, opts?: { lock?: unknown; nodeModules?: string; cacheDir?: string; fetch?: (name: string, entry: { version: string; integrity: string | null }, cacheDir: string) => Promise<Buffer>; pack?: (name: string, version: string, dir: string) => unknown }): Promise<ShipResult>;
  npmPackArgs(name: string, version: string, workDir: string): string[];
  npmPackError(err: unknown): Error;
}
const loadBuild = async () => (await import(pathToFileURL(path.join(REPO, 'scripts', 'build.mjs')).href)) as BuildModule;

/** A ustar header block (+ pax support) for synthetic npm tarballs. */
function tarHeader(name: string, size: number, type: string, mode = 0o644, prefix = ''): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write(mode.toString(8).padStart(7, '0') + '\0', 100, 'ascii');
  h.write('0000000\0', 108, 'ascii');
  h.write('0000000\0', 116, 'ascii');
  h.write(size.toString(8).padStart(11, '0') + '\0', 124, 'ascii');
  h.write('00000000000\0', 136, 'ascii');
  h.write(type, 156, 'ascii');
  h.write('ustar\0' + '00', 257, 'ascii');
  if (prefix) h.write(prefix, 345, 155, 'utf8');
  h.write('        ', 148, 'ascii');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  return h;
}
function tarEntry(name: string, data: string | Buffer, opts: { type?: string; mode?: number; prefix?: string; paxPath?: string } = {}): Buffer {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
  const parts: Buffer[] = [];
  if (opts.paxPath) {
    const rec = (k: string, v: string) => {
      const base = ` ${k}=${v}\n`;
      let len = Buffer.byteLength(base) + 1;
      while (String(len).length + Buffer.byteLength(base) !== len) len = String(len).length + Buffer.byteLength(base);
      return `${len}${base}`;
    };
    const pax = Buffer.from(rec('path', opts.paxPath), 'utf8');
    parts.push(tarHeader('PaxHeader', pax.length, 'x'), pad(pax));
  }
  parts.push(tarHeader(name, body.length, opts.type ?? '0', opts.mode, opts.prefix), pad(body));
  return Buffer.concat(parts);
}
function tgz(...entries: Buffer[]): Buffer {
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
}
const sri = (bytes: Buffer) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

describe('scripts/build.mjs — PTY packages (unit)', () => {
  it('keeps both node-pty flavours external and knows all six platforms', async () => {
    const b = await loadBuild();
    expect(b.PTY_EXTERNALS).toEqual(['@lydell/node-pty', 'node-pty']);
    expect(b.serverBuildOptions('/x').external).toEqual(expect.arrayContaining(['@lydell/node-pty', 'node-pty', 'bufferutil', 'utf-8-validate']));
    expect(b.PTY_PACKAGES).toEqual([
      '@lydell/node-pty',
      '@lydell/node-pty-darwin-arm64',
      '@lydell/node-pty-darwin-x64',
      '@lydell/node-pty-linux-arm64',
      '@lydell/node-pty-linux-x64',
      '@lydell/node-pty-win32-arm64',
      '@lydell/node-pty-win32-x64',
    ]);
  });

  it('the lockfile pins every PTY package to one exact version with a sha512 integrity', async () => {
    const b = await loadBuild();
    const entries = b.ptyLockEntries(JSON.parse(await fsp.readFile(path.join(REPO, 'package-lock.json'), 'utf8')));
    expect(Object.keys(entries)).toEqual(b.PTY_PACKAGES);
    const versions = new Set(Object.values(entries).map((e) => e.version));
    expect([...versions]).toEqual(['1.2.0-beta.15']);
    for (const e of Object.values(entries)) expect(e.integrity).toMatch(/^sha512-[A-Za-z0-9+/]+=*$/);
    expect(b.ptyLockEntries({})).toEqual({});
  });

  it('integrityMatches: sha512 / sha1 SRI strings, several alternatives, none given', async () => {
    const b = await loadBuild();
    const bytes = Buffer.from('tarball bytes ✨');
    expect(b.integrityMatches(bytes, sri(bytes))).toBe(true);
    expect(b.integrityMatches(bytes, sri(Buffer.from('other')))).toBe(false);
    expect(b.integrityMatches(bytes, `${sri(Buffer.from('x'))} sha1-${createHash('sha1').update(bytes).digest('base64')}`)).toBe(true);
    expect(b.integrityMatches(bytes, 'garbage')).toBe(false);
    expect(b.integrityMatches(bytes, null)).toBe(true);
  });

  it('skips only Windows debug symbols', async () => {
    const b = await loadBuild();
    expect(b.skipPtyFile('prebuilds/win32-x64/conpty.pdb')).toBe(true);
    expect(b.skipPtyFile('C:\\x\\CONPTY.PDB')).toBe(true);
    for (const f of ['prebuilds/win32-x64/conpty.node', 'prebuilds/win32-x64/conpty/OpenConsole.exe', 'lib/index.js', 'pdb.txt']) expect(b.skipPtyFile(f)).toBe(false);
  });

  it('untarPackage: files under package/ with their modes, long names (ustar prefix, pax), folders skipped', async () => {
    const b = await loadBuild();
    const long = `lib/${'deep/'.repeat(30)}file ✨.js`;
    const files = b.untarPackage(
      tgz(
        tarEntry('package/', '', { type: '5', mode: 0o755 }),
        tarEntry('package/package.json', '{"name":"x"}'),
        tarEntry('package/prebuilds/darwin-arm64/spawn-helper', Buffer.from([0x7f, 0x45]), { mode: 0o755 }),
        tarEntry('spawn.js', 'p', { prefix: 'package/prebuilds/deep' }),
        tarEntry('ignored-name', 'pax wins', { paxPath: `package/${long}` }),
        tarEntry('package/big.bin', Buffer.alloc(1300, 7)),
      ),
    );
    expect(files.map((f) => [f.path, f.mode])).toEqual([
      ['package.json', 0o644],
      ['prebuilds/darwin-arm64/spawn-helper', 0o755],
      ['prebuilds/deep/spawn.js', 0o644],
      [long, 0o644],
      ['big.bin', 0o644],
    ]);
    expect(files[3].data.toString()).toBe('pax wins');
    expect(files[4].data.equals(Buffer.alloc(1300, 7))).toBe(true);
  });

  it.each(['package/../../evil.js', '/etc/passwd', 'C:/Windows/evil.dll', 'package\\..\\..\\evil.js'])('untarPackage refuses the unsafe path %s', async (name) => {
    const b = await loadBuild();
    expect(() => b.untarPackage(tgz(tarEntry(name, 'x')))).toThrow(/unsafe path/);
  });

  it('unpacks the real platform tarballs of the cache (when a build already fetched them)', async () => {
    const b = await loadBuild();
    const cache = path.join(REPO, 'node_modules', '.cache', 'halugraph-node-pty');
    const tarballs = fs.existsSync(cache) ? fs.readdirSync(cache).filter((f) => f.endsWith('.tgz')) : [];
    for (const t of tarballs) {
      const files = b.untarPackage(fs.readFileSync(path.join(cache, t)));
      expect(files.some((f) => f.path === 'package.json'), t).toBe(true);
      expect(files.some((f) => /^prebuilds\/[a-z0-9]+-[a-z0-9]+\/(pty|conpty)\.node$/.test(f.path)), t).toBe(true);
      if (t.includes('darwin')) expect(files.find((f) => f.path.endsWith('/spawn-helper'))?.mode, t).toBe(0o755);
    }
  });

  it('fetchTarball: fills the cache once, reuses it offline, refetches a corrupt file, never caches a bad download', async () => {
    const b = await loadBuild();
    const cache = path.join(await tmp('hlg-ptycache-'), 'cache ✨');
    const good = tgz(tarEntry('package/package.json', '{}'));
    const entry = { version: '1.2.3', integrity: sri(good) };
    let packs = 0;
    const pack = async (name: string, version: string, dir: string) => {
      packs++;
      expect([name, version]).toEqual(['@scope/pkg-linux-x64', '1.2.3']);
      await fsp.writeFile(path.join(dir, 'scope-pkg-linux-x64-1.2.3.tgz'), good);
    };
    expect((await b.fetchTarball('@scope/pkg-linux-x64', entry, cache, pack)).equals(good)).toBe(true);
    const cached = path.join(cache, 'scope-pkg-linux-x64-1.2.3.tgz');
    expect(fs.readFileSync(cached).equals(good)).toBe(true);
    await b.fetchTarball('@scope/pkg-linux-x64', entry, cache, pack);
    expect(packs).toBe(1); // offline from now on
    await fsp.writeFile(cached, 'corrupt');
    await b.fetchTarball('@scope/pkg-linux-x64', entry, cache, pack);
    expect(packs).toBe(2);
    expect(fs.readFileSync(cached).equals(good)).toBe(true);
    // a download that does not match the lockfile is refused and not cached
    await fsp.rm(cached);
    const evil = async (_n: string, _v: string, dir: string) => fsp.writeFile(path.join(dir, 'x.tgz'), tgz(tarEntry('package/evil.js', 'x')));
    await expect(b.fetchTarball('@scope/pkg-linux-x64', entry, cache, evil)).rejects.toThrow(/integrity/);
    expect(fs.existsSync(cached)).toBe(false);
    // no work folders are left behind
    expect(fs.readdirSync(cache).filter((f) => f.startsWith('.pack-'))).toEqual([]);
    // parallel builds share one cache file
    await Promise.all(Array.from({ length: 6 }, () => b.fetchTarball('@scope/pkg-linux-x64', entry, cache, pack)));
    expect(fs.readFileSync(cached).equals(good)).toBe(true);
  });

  it('shipPty: installed packages are copied, others unpacked; .pdb dropped; modes kept; stale files removed; missing ones reported', async () => {
    const b = await loadBuild();
    const base = await tmp('hlg-shippty-');
    const outdir = path.join(base, 'dist ✨');
    const nodeModules = path.join(base, 'node_modules');
    const names = b.PTY_PACKAGES;
    const lock = { packages: Object.fromEntries(names.map((n) => [`node_modules/${n}`, { version: '1.0.0', integrity: null }])) };
    // "this OS": the main package and linux-x64 are installed (with a stray .pdb); the rest come as tarballs
    for (const n of [names[0], '@lydell/node-pty-linux-x64']) {
      const dir = path.join(nodeModules, ...n.split('/'));
      await fsp.mkdir(path.join(dir, 'prebuilds'), { recursive: true });
      await fsp.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: n, version: '1.0.0' }));
      await fsp.writeFile(path.join(dir, 'prebuilds', 'debug.pdb'), 'symbols');
    }
    // an installed package of another version is not used
    const arm = path.join(nodeModules, '@lydell', 'node-pty-linux-arm64');
    await fsp.mkdir(arm, { recursive: true });
    await fsp.writeFile(path.join(arm, 'package.json'), JSON.stringify({ version: '0.9.0' }));
    // a stale file of an older build
    await fsp.mkdir(path.join(outdir, 'server', 'node_modules', 'old-pkg'), { recursive: true });
    const fetched: string[] = [];
    const fetch = async (name: string) => {
      fetched.push(name);
      if (name.endsWith('win32-arm64')) throw new Error('getaddrinfo ENOTFOUND registry.npmjs.org\nmore');
      return tgz(
        tarEntry('package/package.json', JSON.stringify({ name })),
        tarEntry('package/prebuilds/x/conpty.pdb', 'big'),
        tarEntry('package/prebuilds/x/spawn-helper', 'bin', { mode: 0o755 }),
      );
    };
    const r = await b.shipPty(outdir, { lock, nodeModules, cacheDir: path.join(base, 'cache'), fetch });
    expect(r.dir).toBe(path.join(outdir, 'server', 'node_modules'));
    expect(r.shipped.filter((x) => x.from === 'node_modules').map((x) => x.name)).toEqual([names[0], '@lydell/node-pty-linux-x64']);
    expect(fetched.sort()).toEqual(names.filter((n) => n !== names[0] && !n.endsWith('linux-x64')).sort());
    expect(r.missing).toEqual([{ name: '@lydell/node-pty-win32-arm64', reason: 'getaddrinfo ENOTFOUND registry.npmjs.org' }]);
    expect(r.shipped).toHaveLength(6);
    expect(fs.existsSync(path.join(r.dir, 'old-pkg'))).toBe(false);
    expect(fs.existsSync(path.join(r.dir, '@lydell', 'node-pty-win32-arm64'))).toBe(false); // nothing half-written
    const all = fs.readdirSync(r.dir, { recursive: true }).map(String);
    expect(all.filter((f) => f.endsWith('.pdb'))).toEqual([]);
    expect(fs.readFileSync(path.join(r.dir, '@lydell', 'node-pty-linux-arm64', 'package.json'), 'utf8')).toContain('node-pty-linux-arm64');
    if (!WIN) expect(fs.statSync(path.join(r.dir, '@lydell', 'node-pty-darwin-x64', 'prebuilds', 'x', 'spawn-helper')).mode & 0o777).toBe(0o755);
  });

  it('(review) npm pack prefers npm\'s own cache (exact version + sha512 check: never stale) — offline builds then need no network at all', async () => {
    const b = await loadBuild();
    const args = b.npmPackArgs('@lydell/node-pty-win32-x64', '1.2.0-beta.15', '/w d');
    expect(args.slice(0, 2)).toEqual(['pack', '@lydell/node-pty-win32-x64@1.2.0-beta.15']);
    expect(args).toContain('--prefer-offline');
    expect(args).toContain('--ignore-scripts');
    expect(args[args.indexOf('--pack-destination') + 1]).toBe('/w d');
  });

  it('(review) npmPackError: says why npm failed in one line (the npm error, not the command line)', async () => {
    const b = await loadBuild();
    const stderr = [
      'npm error code EAI_AGAIN',
      'npm error syscall getaddrinfo',
      'npm error request to https://registry.npmjs.org/@lydell%2fnode-pty-darwin-arm64 failed, reason: getaddrinfo EAI_AGAIN registry.npmjs.org',
      'npm error A complete log of this run can be found in: /x/_logs/debug-0.log',
    ].join('\n');
    const failed = Object.assign(new Error('Command failed: /usr/bin/node npm-cli.js pack … --pack-destination /tmp/x'), { stderr: Buffer.from(stderr), status: 1 });
    expect(b.npmPackError(failed).message).toBe('npm pack failed: request to https://registry.npmjs.org/@lydell%2fnode-pty-darwin-arm64 failed, reason: getaddrinfo EAI_AGAIN registry.npmjs.org');
    const notFound = Object.assign(new Error('Command failed'), { stderr: 'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/x - Not found\n', status: 1 });
    expect(b.npmPackError(notFound).message).toBe('npm pack failed: 404 Not Found - GET https://registry.npmjs.org/x - Not found');
    const timedOut = Object.assign(new Error('spawnSync /usr/bin/node ETIMEDOUT'), { code: 'ETIMEDOUT', stderr: '' });
    expect(b.npmPackError(timedOut).message).toBe('npm pack did not finish within 120 s (offline?)');
    expect(b.npmPackError(new Error('spawn EACCES')).message).toBe('npm pack failed: spawn EACCES');
  });

  it('(review) shipPty offline: after the first failed download it stops downloading (one timeout, not one per package) but still uses the cache', async () => {
    const b = await loadBuild();
    const base = await tmp('hlg-shippty-offline-');
    const names = b.PTY_PACKAGES;
    const lock = { packages: Object.fromEntries(names.map((n) => [`node_modules/${n}`, { version: '1.0.0', integrity: null }])) };
    const cacheDir = path.join(base, 'cache');
    await fsp.mkdir(cacheDir, { recursive: true });
    // one package was fetched by an earlier build
    await fsp.writeFile(path.join(cacheDir, 'lydell-node-pty-win32-x64-1.0.0.tgz'), tgz(tarEntry('package/package.json', JSON.stringify({ name: 'cached', version: '1.0.0' }))));
    const packs: string[] = [];
    const pack = async (name: string) => {
      packs.push(name);
      await new Promise((r) => setTimeout(r, 20)); // the real one waits up to 120 s for the network
      throw new Error('npm ERR! network request to https://registry.npmjs.org failed, reason: getaddrinfo EAI_AGAIN\nmore');
    };
    const r = await b.shipPty(path.join(base, 'dist'), { lock, nodeModules: path.join(base, 'no node_modules'), cacheDir, pack });
    expect(packs).toHaveLength(1);
    expect(r.shipped.map((x) => x.name)).toEqual(['@lydell/node-pty-win32-x64']);
    expect(r.missing.map((m) => m.name)).toEqual(names.filter((n) => !n.endsWith('win32-x64')));
    expect(r.missing[0].reason).toMatch(/^npm ERR! network request/);
    for (const m of r.missing.slice(1)) expect(m.reason, m.name).toMatch(/^not downloaded: an earlier download failed \(npm ERR! network request/);
  });

  it('shipPty: a lockfile without the packages ships nothing and says why', async () => {
    const b = await loadBuild();
    const r = await b.shipPty(path.join(await tmp('hlg-shippty-none-'), 'dist'), { lock: {}, fetch: async () => Buffer.alloc(0) });
    expect(r.shipped).toEqual([]);
    expect(r.missing.map((m) => m.reason)).toEqual(Array(7).fill('not in package-lock.json'));
  });
});

/** A module next to the bundle that opens a PTY through the shipped packages (like the server's loader). */
const PTY_PROBE = `import { createRequire } from 'node:module';
let pty;
try {
  pty = createRequire(import.meta.url)('@lydell/node-pty');
} catch (err) {
  console.log('NO-PTY ' + String(err.code || err.message).split('\\n')[0]);
  process.exit(0);
}
const win = process.platform === 'win32';
const p = pty.spawn(win ? 'cmd.exe' : '/bin/sh', [], { cols: 80, rows: 24, cwd: process.cwd(), env: process.env });
let out = '';
p.onData((d) => {
  out += d;
  if (/PTY_(42|Windows_NT)/.test(out)) {
    console.log('PTY-OK');
    p.kill();
    setTimeout(() => process.exit(0), 200);
  }
});
setTimeout(() => p.write(win ? 'echo PTY_%OS%\\r' : 'echo PTY_$((40+2))\\r'), 300);
setTimeout(() => { console.log('PTY-TIMEOUT ' + JSON.stringify(out)); p.kill(); process.exit(1); }, 15000);
`;

describe('scripts/build.mjs + bin/halugraph.js (installed layout)', () => {
  let app: string;
  beforeAll(async () => {
    app = path.join(await tmp('hlg-app-'), 'halugraph app');
    const build = run([path.join(REPO, 'scripts', 'build.mjs'), '--server-only', '--outdir', path.join(app, 'dist')]);
    expect(await build.exit, build.output()).toBe(0);
    await fsp.mkdir(path.join(app, 'bin'), { recursive: true });
    await fsp.copyFile(path.join(REPO, 'bin', 'halugraph.js'), path.join(app, 'bin', 'halugraph.js'));
    await fsp.copyFile(path.join(REPO, 'bin', 'halugraph.cmd'), path.join(app, 'bin', 'halugraph.cmd'));
    await fsp.cp(path.join(REPO, 'templates', 'project'), path.join(app, 'templates', 'project'), { recursive: true });
    await fsp.mkdir(path.join(app, 'dist', 'ui'), { recursive: true });
    await fsp.writeFile(path.join(app, 'dist', 'ui', 'index.html'), '<!doctype html><p>bundled ui ✨</p>');
  }, 60_000);

  it('produces one ESM file whose only imports are node built-ins', async () => {
    const code = await fsp.readFile(path.join(app, 'dist', 'server', 'cli.mjs'), 'utf8');
    expect(code.startsWith("import { createRequire as __hlgCreateRequire } from 'node:module';")).toBe(true);
    const specifiers = [...code.matchAll(/^\s*import\s[^'"]*?from\s*["']([^"']+)["']/gm)].map((m) => m[1]);
    for (const s of specifiers) expect(s, s).toMatch(/^node:|^(fs|path|os|url|http|https|net|events|stream|crypto|util|child_process|zlib|buffer|querystring|string_decoder|tty|assert|fs\/promises|timers|worker_threads|readline|dns|async_hooks|perf_hooks|module|process)$/);
  });

  it('ships @lydell/node-pty with all six platform packages next to the bundle (no .pdb; macOS spawn-helper executable)', () => {
    const nm = path.join(app, 'dist', 'server', 'node_modules', '@lydell');
    expect(fs.readdirSync(nm).sort()).toEqual(['node-pty', 'node-pty-darwin-arm64', 'node-pty-darwin-x64', 'node-pty-linux-arm64', 'node-pty-linux-x64', 'node-pty-win32-arm64', 'node-pty-win32-x64']);
    for (const pkg of fs.readdirSync(nm)) expect(JSON.parse(fs.readFileSync(path.join(nm, pkg, 'package.json'), 'utf8')).version, pkg).toBe('1.2.0-beta.15');
    const files = fs.readdirSync(nm, { recursive: true }).map(String);
    expect(files.filter((f) => /\.pdb$/i.test(f))).toEqual([]);
    for (const p of ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64']) expect(fs.existsSync(path.join(nm, `node-pty-${p}`, 'prebuilds', p, 'pty.node')), p).toBe(true);
    for (const p of ['win32-x64', 'win32-arm64']) {
      for (const f of ['conpty.node', 'conpty_console_list.node', path.join('conpty', 'OpenConsole.exe'), path.join('conpty', 'conpty.dll')]) {
        expect(fs.existsSync(path.join(nm, `node-pty-${p}`, 'prebuilds', p, f)), `${p}/${f}`).toBe(true);
      }
    }
    if (!WIN) for (const p of ['darwin-x64', 'darwin-arm64']) expect(fs.statSync(path.join(nm, `node-pty-${p}`, 'prebuilds', p, 'spawn-helper')).mode & 0o111, p).not.toBe(0);
    let size = 0;
    for (const f of files) {
      const st = fs.statSync(path.join(nm, f));
      if (st.isFile()) size += st.size;
    }
    expect(size).toBeLessThan(8 * 1024 * 1024); // ~3.6 MB without the debug symbols
  });

  it('ptyShipProblems (what make-wip.mjs checks): none for this build; names a missing package or a wrong version', async () => {
    const b = await loadBuild();
    expect(b.ptyShipProblems(path.join(app, 'dist'))).toEqual([]);
    const copy = path.join(await tmp('hlg-ptyproblems-'), 'dist');
    await fsp.cp(path.join(app, 'dist', 'server'), path.join(copy, 'server'), { recursive: true });
    const nm = path.join(copy, 'server', 'node_modules', '@lydell');
    await removeTree(path.join(nm, 'node-pty-win32-arm64'));
    const pkg = path.join(nm, 'node-pty-darwin-x64', 'package.json');
    await fsp.writeFile(pkg, JSON.stringify({ ...JSON.parse(await fsp.readFile(pkg, 'utf8')), version: '1.1.0' }));
    expect(b.ptyShipProblems(copy)).toEqual(['@lydell/node-pty-darwin-x64 is 1.1.0, package-lock.json wants 1.2.0-beta.15', '@lydell/node-pty-win32-arm64 is missing']);
    expect(b.ptyShipProblems(path.join(copy, 'nowhere'))).toHaveLength(7);
  });

  it('(review) ptyShipProblems also refuses debug symbols and (checked where modes exist) a macOS spawn-helper that lost its executable bit', async () => {
    const b = await loadBuild();
    const copy = path.join(await tmp('hlg-ptyproblems2-'), 'dist');
    await fsp.cp(path.join(app, 'dist', 'server'), path.join(copy, 'server'), { recursive: true });
    const nm = path.join(copy, 'server', 'node_modules', '@lydell');
    expect(b.ptyShipProblems(copy)).toEqual([]);
    await fsp.writeFile(path.join(nm, 'node-pty-win32-x64', 'prebuilds', 'win32-x64', 'conpty.pdb'), 'symbols');
    const helper = path.join(nm, 'node-pty-darwin-arm64', 'prebuilds', 'darwin-arm64', 'spawn-helper');
    await fsp.chmod(helper, 0o644);
    const problems = b.ptyShipProblems(copy);
    expect(problems).toContain('@lydell/node-pty-win32-x64 ships debug symbols (prebuilds/win32-x64/conpty.pdb)');
    if (WIN) expect(problems).toHaveLength(1); // Windows has no executable bit to check (builds for macOS are made on Linux / macOS)
    else expect(problems).toContain('@lydell/node-pty-darwin-arm64: prebuilds/darwin-arm64/spawn-helper is not executable (macOS terminals would fail)');
  });

  it('the shipped packages open a PTY from a folder with no other node_modules, and fail cleanly without them', async () => {
    const lonely = path.join(await tmp('hlg-ptyship-'), 'app ✨');
    await fsp.cp(path.join(app, 'dist', 'server'), path.join(lonely, 'server'), { recursive: true });
    const probe = path.join(lonely, 'server', 'pty-probe.mjs');
    await fsp.writeFile(probe, PTY_PROBE);
    // watched like every child (e2e/parent-watch.mjs leaves node-pty's ConPTY worker thread alone)
    const ok = run([probe], { cwd: lonely });
    expect(await ok.exit, ok.output()).toBe(0);
    expect(ok.output()).toContain('PTY-OK');
    await removeTree(path.join(lonely, 'server', 'node_modules'));
    const none = run([probe], { cwd: lonely });
    expect(await none.exit, none.output()).toBe(0);
    expect(none.output()).toContain('NO-PTY MODULE_NOT_FOUND');
  }, 60_000);

  it('the bundled server reports its terminal backend: @lydell/node-pty when shipped, a clean fallback when the folder is gone', async () => {
    const copy = path.join(await tmp('hlg-ptyserver-'), 'halugraph app');
    await fsp.cp(app, copy, { recursive: true });
    const info = async (): Promise<{ terminal?: { available: boolean; backend?: string; reason?: string } }> => {
      const project = path.join(await tmp('hlg-ptyserver-proj-'), 'proj');
      const p = run([path.join(copy, 'bin', 'halugraph.js'), project, '--port', '0', '--no-open'], { cwd: copy });
      const url = await waitFor(() => /listening on (http:\/\/\S+)/.exec(p.output())?.[1], 30_000, () => `the bundled server\n${p.output()}`);
      const json = await (await fetch(`${url}api/project`)).json();
      await fetch(`${url}api/shutdown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(await p.exit).toBe(0);
      return json;
    };
    expect((await info()).terminal).toEqual({ available: true, backend: '@lydell/node-pty' });
    await removeTree(path.join(copy, 'dist', 'server', 'node_modules'));
    const fallback = (await info()).terminal!;
    if (WIN) expect(fallback).toMatchObject({ available: false, reason: expect.stringMatching(/node-pty/) });
    else expect(fallback.backend === 'python-pty' || (fallback.available === false && /node-pty/.test(fallback.reason ?? ''))).toBe(true);
    expect(fallback.backend).not.toBe('@lydell/node-pty');
  }, 90_000);

  it('bin runs the bundle (--version) from a folder without node_modules', async () => {
    const p = run([path.join(app, 'bin', 'halugraph.js'), '--version'], { cwd: app });
    expect(await p.exit).toBe(0);
    expect(p.output().trim()).toBe(`halugraph ${HALUGRAPH_VERSION}`);
  });

  it('the bundled server initializes a project, serves the UI next to it (dist/ui) and the API, and stops', async () => {
    const project = path.join(await tmp('hlg-bundle-proj-'), 'bundled project ✨');
    const p = run([path.join(app, 'bin', 'halugraph.js'), project, '--port', '0', '--no-open'], { cwd: app });
    const url = await waitFor(() => /listening on (http:\/\/\S+)/.exec(p.output())?.[1], 30_000, () => `the bundled server\n${p.output()}`);
    expect(fs.existsSync(path.join(project, '.hlg'))).toBe(true);
    expect(await (await fetch(url)).text()).toContain('bundled ui ✨');
    expect((await (await fetch(`${url}api/project`)).json()).root).toBe(project);
    const ws = await (await fetch(`${url}api/graphs`)).json();
    expect(ws.graphs.map((g: { name: string }) => g.name)).toContain('main');
    await fetch(`${url}api/shutdown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(await p.exit).toBe(0);
  });
});

/** Run a .cmd through cmd.exe the way Node's shell mode does (`cmd /d /s /c ""<cmd>" <args>"`). Windows only. */
function runCmd(cmdFile: string, args: string[], opts: { cwd: string }): Proc {
  const line = [`"${cmdFile}"`, ...args.map((a) => (/[\s"]/.test(a) ? `"${a}"` : a))].join(' ');
  const child = spawn('cmd.exe', ['/d', '/s', '/c', `"${line}"`], { cwd: opts.cwd, env: { ...env }, windowsVerbatimArguments: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let out = '';
  child.stdout!.setEncoding('utf8').on('data', (d: string) => (out += d));
  child.stderr!.setEncoding('utf8').on('data', (d: string) => (out += d));
  return { child, output: () => out, exit: new Promise((r) => child.on('close', (code) => r(code))) };
}

describe('bin/halugraph.cmd (the Windows launcher, spec §10)', () => {
  it('is a CRLF batch file that runs node "%~dp0halugraph.js" %* and passes the exit code through', async () => {
    const text = await fsp.readFile(path.join(REPO, 'bin', 'halugraph.cmd'), 'utf8');
    expect(text.startsWith('@echo off\r\n')).toBe(true);
    expect(text.split('\r\n').every((line, i, all) => i === all.length - 1 || !line.includes('\n'))).toBe(true); // CRLF only
    expect(text).toContain('node "%~dp0halugraph.js" %*\r\n');
    expect(text.trimEnd().endsWith('exit /b %ERRORLEVEL%')).toBe(true);
  });

  // Windows only: needs cmd.exe (the file's content is checked on every OS above)
  it.runIf(WIN)('(Windows) runs the bundle from an installed folder with a space in its path: --version, exit codes, arguments with spaces and unicode', async () => {
    const app = path.join(await tmp('hlg-cmd-'), 'halugraph app ✨');
    const build = run([path.join(REPO, 'scripts', 'build.mjs'), '--server-only', '--outdir', path.join(app, 'dist')]);
    expect(await build.exit, build.output()).toBe(0);
    await fsp.mkdir(path.join(app, 'bin'), { recursive: true });
    for (const f of ['halugraph.js', 'halugraph.cmd']) await fsp.copyFile(path.join(REPO, 'bin', f), path.join(app, 'bin', f));
    await fsp.cp(path.join(REPO, 'templates', 'project'), path.join(app, 'templates', 'project'), { recursive: true });
    const cmd = path.join(app, 'bin', 'halugraph.cmd');
    const version = runCmd(cmd, ['--version'], { cwd: app });
    expect(await version.exit, version.output()).toBe(0);
    expect(version.output().trim()).toBe(`halugraph ${HALUGRAPH_VERSION}`);
    const usage = runCmd(cmd, ['--definitely-not-an-option'], { cwd: app });
    expect(await usage.exit).toBe(1);
    const project = path.join(await tmp('hlg-cmd-proj-'), 'my project ✨');
    const init = runCmd(cmd, ['init', project, '--name', 'Cmd Synth'], { cwd: app });
    expect(await init.exit, init.output()).toBe(0);
    expect(fs.readFileSync(path.join(project, '.hlg'), 'utf8')).toContain('Cmd Synth');
    expect(init.output()).toContain(`Start it with:  halugraph "${project}"`);
  }, 90_000);
});

describe('bin/halugraph.js fallbacks', () => {
  it('runs the TypeScript sources through tsx in a checkout (HALUGRAPH_FROM_SOURCE forces it)', async () => {
    const p = run([path.join(REPO, 'bin', 'halugraph.js'), '--version'], { env: { HALUGRAPH_FROM_SOURCE: '1' } });
    expect(await p.exit, p.output()).toBe(0);
    expect(p.output().trim()).toBe(`halugraph ${HALUGRAPH_VERSION}`);
  });

  it('explains an incomplete installation', async () => {
    const lonely = path.join(await tmp('hlg-lonely-'), 'bin');
    await fsp.mkdir(lonely);
    await fsp.copyFile(path.join(REPO, 'bin', 'halugraph.js'), path.join(lonely, 'halugraph.js'));
    const p = run([path.join(lonely, 'halugraph.js'), '--version'], { cwd: lonely });
    expect(await p.exit).toBe(1);
    expect(p.output()).toMatch(/incomplete/);
  });

  it('is executable with a node shebang', async () => {
    const text = await fsp.readFile(path.join(REPO, 'bin', 'halugraph.js'), 'utf8');
    expect(text.startsWith('#!/usr/bin/env node\n')).toBe(true);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(REPO, 'bin', 'halugraph.js')).mode & 0o111).not.toBe(0);
  });
});

describe('scripts/dev.mjs', () => {
  it('starts the server from source plus the Vite dev server proxying the API; Ctrl+C stops both', async () => {
    const project = path.join(await tmp('hlg-dev-'), 'dev project');
    const uiPort = await freePort();
    const group = !WIN;
    const p = run([path.join(REPO, 'scripts', 'dev.mjs'), project, '--port', '0', '--ui-port', String(uiPort)], { detached: group, signals: WIN });
    const info = await waitFor(
      async () => {
        try {
          const res = await fetch(`http://localhost:${uiPort}/api/project`);
          return res.ok ? ((await res.json()) as { root: string }) : undefined;
        } catch {
          return undefined;
        }
      },
      45_000,
      () => `the dev proxy\n${p.output()}`,
    );
    expect(info.root).toBe(project);
    // a mutating request through the proxy carries the dev server's Origin and must be accepted
    const res = await fetch(`http://localhost:${uiPort}/api/agent/notify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: `http://localhost:${uiPort}` },
      body: JSON.stringify({ message: 'through the dev proxy' }),
    });
    expect(res.status).toBe(200);
    // M5: Vite's own index.html carries the server's terminal token (scripts/viteTerminalToken.ts), so
    // terminals work in dev mode — REST and the WebSocket through Vite's proxy
    const page = await (await fetch(`http://localhost:${uiPort}/`)).text();
    const token = new RegExp(`<meta name="${TERMINAL_TOKEN_META}" content="([A-Za-z0-9_-]+)"`).exec(page)?.[1];
    expect(token, page).toBeTruthy();
    const viaVite = (p: string, init: RequestInit = {}) =>
      fetch(`http://localhost:${uiPort}${p}`, { ...init, headers: { origin: `http://localhost:${uiPort}`, 'content-type': 'application/json', [TERMINAL_TOKEN_HEADER]: token!, ...(init.headers ?? {}) } });
    expect((await viaVite('/api/terminals', { headers: { [TERMINAL_TOKEN_HEADER]: 'wrong-token-wrong-token' } })).status).toBe(403);
    expect((await viaVite('/api/terminals')).status).toBe(200);
    const created = await viaVite('/api/terminals', { method: 'POST', body: JSON.stringify({ cols: 80, rows: 24 }) });
    expect(created.status, await created.clone().text()).toBe(200);
    const { terminal } = (await created.json()) as { terminal: { id: string } };
    const ws = new WebSocket(`ws://localhost:${uiPort}/ws/terminal/${encodeURIComponent(terminal.id)}?token=${encodeURIComponent(token!)}`, { origin: `http://localhost:${uiPort}` });
    let out = '';
    ws.on('message', (data, isBinary) => {
      if (isBinary) out += data.toString();
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.send(Buffer.from('echo dev-$((6*7))\r'));
    await waitFor(() => out.includes('dev-42') || undefined, 20_000, () => `the shell's answer through the dev proxy\n${out}`);
    ws.close();
    expect((await viaVite(`/api/terminals/${encodeURIComponent(terminal.id)}`, { method: 'DELETE' })).status).toBe(200);
    // a terminal's Ctrl+C signals the whole process group: the server gets SIGINT itself AND dev.mjs forwards
    // SIGTERM. Windows: a real Ctrl+C on dev.mjs's console reaches dev.mjs, the server and vite; dev.mjs
    // then asks the server with POST /api/shutdown (never TerminateProcess)
    if (group) process.kill(-p.child.pid!, 'SIGINT');
    else signalChild(p.child, 'SIGINT');
    expect(await p.exit).toBe(0);
    await waitFor(() => !fs.existsSync(path.join(project, 'util', 'instance.json')) || undefined, 10_000, 'server shutdown');
    expect(p.output()).not.toMatch(/exiting immediately/); // the doubled signal must not skip the cleanup
    const registry = path.join(env.HALUGRAPH_HOME!, 'instances');
    expect(fs.existsSync(registry) ? fs.readdirSync(registry) : []).toEqual([]);
  }, 60_000);
});
