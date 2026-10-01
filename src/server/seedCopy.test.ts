import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { makeRng } from '../shared/testHelpers';
import { SEED_COPY_CONCURRENCY, copySeed, isSeedExcluded } from './seedCopy';
import { rmrf } from './fsutil';

const tmpDirs: string[] = [];
async function tmp(prefix = 'hlg-seed-'): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => rmrf(d)));
});

const WIN = process.platform === 'win32';
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

/** Whether this process may create symlinks: always on POSIX; on Windows only with Developer Mode / elevated. */
function canSymlink(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg-symprobe-'));
  try {
    fs.writeFileSync(path.join(dir, 't'), '');
    fs.symlinkSync(path.join(dir, 't'), path.join(dir, 'l'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const SYMLINKS = canSymlink();

/** A relative link target as the platform stores it (Windows symlinks keep `\\`: Node converts `/`). */
const native = (target: string): string => (WIN ? target.replace(/\//g, '\\') : target);

/** fs.symlink as on Windows without the symlink privilege: EPERM, except for junctions. */
const noSymlinkPrivilege = async (target: string, file: string, type?: 'file' | 'dir' | 'junction'): Promise<void> => {
  if (type === 'junction') return fsp.symlink(target, file, 'junction');
  throw Object.assign(new Error(`EPERM: operation not permitted, symlink '${target}' -> '${file}'`), { code: 'EPERM', syscall: 'symlink' });
};

async function put(root: string, rel: string, content: string | Buffer = rel): Promise<void> {
  const abs = path.join(root, ...rel.split('/'));
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, content);
}

/** Every entry below `dir` as `rel` (files), `rel/` (folders) or `rel -> target` (symlinks), sorted. */
async function listing(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function visit(rel: string): Promise<void> {
    for (const e of await fsp.readdir(rel ? path.join(dir, rel) : dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) out.push(`${r} -> ${await fsp.readlink(path.join(dir, r))}`);
      else if (e.isDirectory()) {
        out.push(`${r}/`);
        await visit(r);
      } else if (e.isFile()) out.push(r);
      else out.push(`${r} (special)`);
    }
  }
  await visit('');
  return out.sort();
}

async function seedTree(): Promise<{ src: string; dst: string; outside: string }> {
  const base = await tmp('hlg seed ✨ ');
  const src = path.join(base, 'prev app — 音');
  const dst = path.join(base, 'next', 'app');
  const outside = path.join(base, 'outside');
  await put(outside, 'secret.txt', 'outside the seed');
  await put(src, 'index.html', '<h1>hi</h1>');
  await put(src, 'package.json', '{"name":"app"}');
  await put(src, 'package-lock.json', '{"lockfileVersion":3}');
  await put(src, 'vite.config.ts', 'export default {};');
  await put(src, 'tsconfig.json', '{}');
  await put(src, 'tsconfig.tsbuildinfo', '{"version":"x"}');
  await put(src, 'src/main.ts', 'import "./graphs/main.ts";');
  await put(src, 'src/nodes/main/osc 1.ts', 'export default 1;');
  await put(src, 'src/nodes/ünï cödé/ノード.ts', 'export default 2;');
  await put(src, 'src/dist/keep.ts', 'a src/dist folder is source, not output');
  await put(src, 'node_modules/x/index.js', 'module.exports = 1;');
  await put(src, 'node_modules/x/dist/x.js', 'packages ship dist/ folders');
  await put(src, 'node_modules/x/debug.log', 'package files are copied verbatim');
  await put(src, 'node_modules/.vite/deps/_metadata.json', '{"hash":"abc"}');
  await put(src, 'node_modules/.bin/.keep', '');
  await put(src, 'dist/index.html', 'stale output');
  await put(src, 'dist/assets/a.js', 'stale output');
  await put(src, 'npm-debug.log', 'log');
  await put(src, 'src/build.log', 'log');
  await put(src, 'src/.main.ts.swp', 'swap');
  await put(src, 'src/main.ts~', 'backup');
  await put(src, 'src/x.tmp', 'temp');
  return { src, dst, outside };
}

describe('isSeedExcluded', () => {
  it.each([
    ['dist', true, true],
    ['dist', false, true],
    ['dist/index.html', false, true],
    ['npm-debug.log', false, true],
    ['src/build.log', false, true],
    ['src/x.tmp', false, true],
    ['src/main.ts~', false, true],
    ['src/.main.ts.swp', false, true],
    ['src/#main.ts#', false, true],
    ['.#lock', false, true],
    ['src/dist', true, false],
    ['src/dist/keep.ts', false, false],
    ['src/main.ts', false, false],
    ['tsconfig.tsbuildinfo', false, false],
    ['package-lock.json', false, false],
    ['node_modules', true, false],
    ['node_modules/x/dist', true, false],
    ['node_modules/x/debug.log', false, false],
    ['node_modules/x/file.tmp', false, false],
    ['node_modules/.vite/deps/_metadata.json', false, false],
    ['src/log', false, false],
    ['src/catalog.ts', false, false],
  ])('%s (dir: %s) → excluded %s', (rel, dir, excluded) => {
    expect(isSeedExcluded(rel, dir)).toBe(excluded);
  });
});

describe('copySeed', () => {
  it('copies sources, config, lockfiles, node_modules and caches; skips dist/, logs and temp files', async () => {
    const { src, dst } = await seedTree();
    const res = await copySeed(src, dst);
    expect(await listing(dst)).toEqual([
      'index.html',
      'node_modules/',
      'node_modules/.bin/',
      'node_modules/.bin/.keep',
      'node_modules/.vite/',
      'node_modules/.vite/deps/',
      'node_modules/.vite/deps/_metadata.json',
      'node_modules/x/',
      'node_modules/x/debug.log',
      'node_modules/x/dist/',
      'node_modules/x/dist/x.js',
      'node_modules/x/index.js',
      'package-lock.json',
      'package.json',
      'src/',
      'src/dist/',
      'src/dist/keep.ts',
      'src/main.ts',
      'src/nodes/',
      'src/nodes/main/',
      'src/nodes/main/osc 1.ts',
      'src/nodes/ünï cödé/',
      'src/nodes/ünï cödé/ノード.ts',
      'tsconfig.json',
      'tsconfig.tsbuildinfo',
      'vite.config.ts',
    ]);
    expect(await fsp.readFile(path.join(dst, 'src/nodes/ünï cödé/ノード.ts'), 'utf8')).toBe('export default 2;');
    expect(res.files).toBe(15);
    expect(res.skipped).toEqual([]);
    // the source is untouched
    expect(await fsp.readFile(path.join(src, 'dist/index.html'), 'utf8')).toBe('stale output');
  });

  it('a copy is independent of its seed: writing the copy never changes the old compile (no hard links)', async () => {
    const { src, dst } = await seedTree();
    await copySeed(src, dst);
    await fsp.writeFile(path.join(dst, 'node_modules/x/index.js'), 'changed');
    await fsp.appendFile(path.join(dst, 'src/main.ts'), '\n// edited');
    expect(await fsp.readFile(path.join(src, 'node_modules/x/index.js'), 'utf8')).toBe('module.exports = 1;');
    expect(await fsp.readFile(path.join(src, 'src/main.ts'), 'utf8')).toBe('import "./graphs/main.ts";');
    const [a, b] = await Promise.all([fsp.stat(path.join(src, 'src/main.ts')), fsp.stat(path.join(dst, 'src/main.ts'))]);
    expect(a.ino).not.toBe(b.ino);
  });

  it.runIf(!WIN)('POSIX: keeps permission bits (executables in node_modules stay executable)', async () => {
    const { src, dst } = await seedTree();
    await put(src, 'node_modules/x/bin/cli.js', '#!/usr/bin/env node\n');
    await fsp.chmod(path.join(src, 'node_modules/x/bin/cli.js'), 0o755);
    await fsp.chmod(path.join(src, 'package.json'), 0o600);
    await copySeed(src, dst);
    expect((await fsp.stat(path.join(dst, 'node_modules/x/bin/cli.js'))).mode & 0o777).toBe(0o755);
    expect((await fsp.stat(path.join(dst, 'package.json'))).mode & 0o777).toBe(0o600);
  });

  it.runIf(WIN)('Windows: no permission bits — a read-only file stays read-only, the rest is writable', async () => {
    const { src, dst } = await seedTree();
    await put(src, 'node_modules/x/bin/cli.js', '#!/usr/bin/env node\n');
    await fsp.chmod(path.join(src, 'node_modules/x/bin/cli.js'), 0o755); // (no effect on Windows)
    await fsp.chmod(path.join(src, 'package.json'), 0o444); // the read-only attribute
    try {
      await copySeed(src, dst);
      expect((await fsp.stat(path.join(dst, 'node_modules/x/bin/cli.js'))).mode & 0o777).toBe(0o666);
      expect((await fsp.stat(path.join(dst, 'package.json'))).mode & 0o777).toBe(0o444);
    } finally {
      for (const f of [path.join(src, 'package.json'), path.join(dst, 'package.json')]) await fsp.chmod(f, 0o666).catch(() => undefined);
    }
  });

  // (needs the symlink privilege on Windows: Developer Mode or an elevated process; without it the EPERM
  // fallback below applies — tested everywhere with an injected symlink call, and for real on such machines)
  it.runIf(SYMLINKS)('recreates symlinks as symlinks and never follows them (outside targets, folders, cycles, dangling)', async () => {
    const { src, dst, outside } = await seedTree();
    await fsp.symlink('../x/index.js', path.join(src, 'node_modules/.bin/x'));
    await fsp.symlink(outside, path.join(src, 'node_modules/escape'));
    await fsp.symlink(path.join(outside, 'secret.txt'), path.join(src, 'secret-link.txt'));
    await fsp.symlink('.', path.join(src, 'src/self'));
    await fsp.symlink('does-not-exist', path.join(src, 'src/dangling'));
    const res = await copySeed(src, dst);
    const all = await listing(dst);
    expect(all).toContain(`node_modules/.bin/x -> ${native('../x/index.js')}`);
    expect(all).toContain(`node_modules/escape -> ${outside}`);
    expect(all).toContain(`secret-link.txt -> ${path.join(outside, 'secret.txt')}`);
    expect(all).toContain('src/self -> .');
    expect(all).toContain('src/dangling -> does-not-exist');
    // never followed: nothing of the outside folder was copied in, and the cycle did not recurse
    expect(all.filter((e) => e.includes('secret.txt') && !e.includes('->'))).toEqual([]);
    expect(all.filter((e) => e.startsWith('src/self/'))).toEqual([]);
    expect(res.links).toBe(5);
    expect(res.unlinked).toEqual([]);
    // a relative link inside the app still resolves inside the NEW app
    expect(await fsp.realpath(path.join(dst, 'node_modules/.bin/x'))).toBe(await fsp.realpath(path.join(dst, 'node_modules/x/index.js')));
  });

  it('no symlink privilege (Windows without Developer Mode: EPERM): file links become copies, folder links junctions, dangling links are skipped — all reported', async () => {
    const { src, dst, outside } = await seedTree();
    if (SYMLINKS) {
      await fsp.symlink('../x/index.js', path.join(src, 'node_modules/.bin/x'), 'file');
      await fsp.symlink(outside, path.join(src, 'node_modules/escape'), 'dir');
      await fsp.symlink(path.join(src, 'src'), path.join(src, 'src-alias'), 'dir'); // absolute, into the seed
      await fsp.symlink('does-not-exist', path.join(src, 'src/dangling'), 'file');
    } else {
      // (a Windows machine without the privilege: only junctions can exist in the seed)
      await fsp.symlink(outside, path.join(src, 'node_modules/escape'), 'junction');
      await fsp.symlink(path.join(src, 'src'), path.join(src, 'src-alias'), 'junction');
    }
    const res = await copySeed(src, dst, { symlink: noSymlinkPrivilege });
    const expected = [
      ...(SYMLINKS ? [{ path: 'node_modules/.bin/x', as: 'copied' }] : []),
      { path: 'node_modules/escape', as: 'junction' },
      { path: 'src-alias', as: 'junction' },
      ...(SYMLINKS ? [{ path: 'src/dangling', as: 'skipped' }] : []),
    ];
    expect(res.unlinked).toEqual(expected);
    if (SYMLINKS) {
      expect((await fsp.lstat(path.join(dst, 'node_modules/.bin/x'))).isFile()).toBe(true);
      expect(await fsp.readFile(path.join(dst, 'node_modules/.bin/x'), 'utf8')).toBe('module.exports = 1;');
      expect(fs.existsSync(path.join(dst, 'src/dangling'))).toBe(false);
    }
    // folder links: never followed (nothing of `outside` was copied in), still pointing where they did —
    // a link into the seed rebased into the copy
    expect((await fsp.lstat(path.join(dst, 'node_modules/escape'))).isSymbolicLink()).toBe(true);
    expect(await fsp.realpath(path.join(dst, 'node_modules/escape'))).toBe(await fsp.realpath(outside));
    expect(await fsp.realpath(path.join(dst, 'src-alias'))).toBe(await fsp.realpath(path.join(dst, 'src')));
    expect((await listing(dst)).filter((e) => e.includes('secret.txt'))).toEqual([]);
  });

  it('other symlink errors are not swallowed', async () => {
    const { src, dst, outside } = await seedTree();
    await fsp.symlink(outside, path.join(src, 'node_modules/escape'), WIN && !SYMLINKS ? 'junction' : 'dir');
    const failing = async (): Promise<void> => {
      throw Object.assign(new Error('EIO: i/o error, symlink'), { code: 'EIO' });
    };
    await expect(copySeed(src, dst, { symlink: failing })).rejects.toMatchObject({ code: 'EIO' });
  });

  it.runIf(SYMLINKS)('an absolute symlink into the seed is rebased into the copy (the new app never points into the old one)', async () => {
    const { src, dst } = await seedTree();
    await fsp.symlink(path.join(src, 'node_modules', 'x'), path.join(src, 'node_modules/x-alias'));
    await fsp.symlink(src, path.join(src, 'root-link'));
    await copySeed(src, dst);
    expect(await fsp.readlink(path.join(dst, 'node_modules/x-alias'))).toBe(path.join(dst, 'node_modules', 'x'));
    expect(await fsp.readlink(path.join(dst, 'root-link'))).toBe(dst);
  });

  it.runIf(SYMLINKS)('a top-level dist that is a symlink (e.g. into the old compile\'s build) is not copied either', async () => {
    const { src, dst, outside } = await seedTree();
    await fsp.rm(path.join(src, 'dist'), { recursive: true });
    await fsp.symlink('../../build/prev', path.join(src, 'dist'));
    await fsp.symlink(outside, path.join(src, 'npm-debug-2.log'));
    await copySeed(src, dst);
    const all = await listing(dst);
    // a relative dist link would point the NEW compile's dist at the OLD compile's build folder
    expect(all.filter((e) => e === 'dist' || e.startsWith('dist ') || e.startsWith('dist/'))).toEqual([]);
    expect(all.filter((e) => e.startsWith('npm-debug-2.log'))).toEqual([]);
  });

  // (POSIX only: Windows has no FIFOs, and its AF_UNIX sockets are not files Node can create or list as such)
  it.runIf(!WIN)('POSIX: skips special files (a FIFO, a unix socket) and reports them', async () => {
    const { src, dst } = await seedTree();
    const fifo = spawnSync('mkfifo', [path.join(src, 'src', 'pipe')]);
    const hasFifo = fifo.status === 0;
    const sockDir = await tmp('hlgs-');
    const sockPath = path.join(sockDir, 's.sock');
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
      // a socket inside the seed: bind in a short folder, then move the socket file in
      await fsp.rename(sockPath, path.join(src, 'src', 'sock'));
      const res = await copySeed(src, dst);
      const expected = ['src/sock', ...(hasFifo ? ['src/pipe'] : [])].sort();
      expect([...res.skipped].sort()).toEqual(expected);
      for (const s of expected) expect(fs.existsSync(path.join(dst, s))).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('odd file names are copied byte for byte (leading dash, dots, 255 characters, NFD; POSIX: newline, backslash, quotes, trailing space)', async () => {
    const base = await tmp();
    const src = path.join(base, 'src');
    const portable = ['-rf', '--help', 'a..b', ' lead space', 'x'.repeat(255), 'cafe\u0301.ts', 'café.ts', '$(echo pwned).ts', "it's.ts", '[x] {y} (z) #1 %20 &.ts', '日本語 ✨.ts'];
    // Windows forbids \\ / : * ? " < > | and control characters in names, and drops trailing dots / spaces
    const posixOnly = ['line\nbreak.ts', 'back\\slash.ts', '...', ' lead and trail ', "it's \"quoted\".ts", 'tab\there.ts', 'a:b', 'star*?.ts'];
    const names = WIN ? portable : [...portable, ...posixOnly];
    for (const n of names) await put(src, `src/odd/${n}`, `content of ${JSON.stringify(n)}`);
    const dst = path.join(base, 'dst');
    const res = await copySeed(src, dst);
    expect(res.files).toBe(names.length);
    const copied = await fsp.readdir(path.join(dst, 'src', 'odd'));
    expect([...copied].sort()).toEqual([...names].sort());
    for (const n of names) expect(await fsp.readFile(path.join(dst, 'src', 'odd', n), 'utf8')).toBe(`content of ${JSON.stringify(n)}`);
  });

  it('refuses to copy into an existing folder and needs a folder as the seed', async () => {
    const { src, dst } = await seedTree();
    await fsp.mkdir(dst, { recursive: true });
    await expect(copySeed(src, dst)).rejects.toMatchObject({ code: 'EEXIST' });
    const file = path.join(await tmp(), 'f');
    await fsp.writeFile(file, 'x');
    await expect(copySeed(file, path.join(path.dirname(file), 'out'))).rejects.toThrow(/not a folder/);
    await expect(copySeed(path.join(path.dirname(file), 'missing'), path.join(path.dirname(file), 'out2'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('an empty seed yields an empty folder', async () => {
    const base = await tmp();
    await fsp.mkdir(path.join(base, 'src'));
    const res = await copySeed(path.join(base, 'src'), path.join(base, 'dst'));
    expect(await listing(path.join(base, 'dst'))).toEqual([]);
    expect(res).toMatchObject({ files: 0, links: 0, skipped: [] });
  });

  it('an already aborted signal copies nothing', async () => {
    const { src, dst } = await seedTree();
    const ac = new AbortController();
    ac.abort();
    await expect(copySeed(src, dst, { signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fs.existsSync(dst)).toBe(false);
  });

  it('aborting mid-copy stops between files and settles every in-flight operation before rejecting', async () => {
    const { src, dst } = await seedTree();
    for (let i = 0; i < 200; i++) await put(src, `node_modules/many/f${i}.js`, `// ${i}`);
    const ac = new AbortController();
    let seen = 0;
    const p = copySeed(src, dst, {
      signal: ac.signal,
      beforeEntry: () => {
        if (++seen === 20) ac.abort();
      },
    });
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    const after = await listing(dst);
    // nothing is still being written once the promise settled
    await new Promise((r) => setTimeout(r, 50));
    expect(await listing(dst)).toEqual(after);
    expect(after.filter((e) => !e.endsWith('/')).length).toBeLessThan(40);
  });

  it('never rejects while a file operation is still in flight (abort and error alike)', async () => {
    const { src, dst } = await seedTree();
    for (let i = 0; i < 40; i++) await put(src, `node_modules/many/f${i}.js`, `// ${i}`);
    const real = fsp.copyFile.bind(fsp);
    let inFlight = 0;
    const spy = vi.spyOn(fsp, 'copyFile').mockImplementation(async (...args: Parameters<typeof fsp.copyFile>) => {
      inFlight++;
      try {
        await new Promise((r) => setTimeout(r, 15));
        return await real(...args);
      } finally {
        inFlight--;
      }
    });
    try {
      for (const mode of ['abort', 'error'] as const) {
        const ac = new AbortController();
        let seen = 0;
        const p = copySeed(src, `${dst}-${mode}`, {
          signal: ac.signal,
          beforeEntry: () => {
            if (++seen !== 12) return;
            if (mode === 'abort') ac.abort();
            else throw new Error('boom');
          },
        });
        let atSettle = -1;
        await p.then(
          () => undefined,
          () => {
            atSettle = inFlight;
          },
        );
        expect(atSettle, mode).toBe(0);
      }
    } finally {
      spy.mockRestore();
    }
  });

  // (root reads everything: no read error to provoke with chmod)
  it.skipIf(IS_ROOT)('a read error rejects (with the file named) after in-flight operations settled (POSIX: chmod 000; Windows: an ACL denying reads)', async () => {
    const { src, dst } = await seedTree();
    for (let i = 0; i < 50; i++) await put(src, `node_modules/many/f${i}.js`, `// ${i}`);
    const unreadable = path.join(src, 'src/nodes/main/osc 1.ts');
    // Windows: chmod only toggles the read-only attribute; deny reading to Everyone (S-1-1-0) instead
    const lock = (): void => void (WIN ? spawnSync('icacls', [unreadable, '/deny', '*S-1-1-0:(R)'], { stdio: 'ignore' }) : fs.chmodSync(unreadable, 0o000));
    const unlock = (): void => void (WIN ? spawnSync('icacls', [unreadable, '/remove:d', '*S-1-1-0'], { stdio: 'ignore' }) : fs.chmodSync(unreadable, 0o644));
    lock();
    try {
      const err = (await copySeed(src, dst).catch((e: unknown) => e)) as NodeJS.ErrnoException;
      expect(err.code).toBe(WIN ? 'EPERM' : 'EACCES');
      expect(err.message).toContain('osc 1.ts');
      const after = await listing(dst);
      await new Promise((r) => setTimeout(r, 50));
      expect(await listing(dst)).toEqual(after);
    } finally {
      unlock();
    }
  });

  it(`never runs more than the concurrency bound (default ${SEED_COPY_CONCURRENCY}) of file operations at once`, async () => {
    const { src, dst } = await seedTree();
    for (let i = 0; i < 60; i++) await put(src, `src/many/f${i}.ts`, `// ${i}`);
    for (const concurrency of [1, 3, undefined]) {
      const out = `${dst}-${concurrency ?? 'default'}`;
      let active = 0;
      let peak = 0;
      await copySeed(src, out, {
        concurrency,
        beforeEntry: async () => {
          active++;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 2));
          active--;
        },
      });
      const bound = concurrency ?? SEED_COPY_CONCURRENCY;
      expect(peak).toBeLessThanOrEqual(bound);
      if (bound > 1) expect(peak).toBeGreaterThan(1);
      expect((await listing(out)).filter((e) => e.startsWith('src/many/') && !e.endsWith('/'))).toHaveLength(60);
    }
  });

  it('random trees (seeded) are copied exactly, minus the exclusions', async () => {
    const seed = 20260929;
    const rng = makeRng(seed);
    const base = await tmp();
    const src = path.join(base, 'src');
    const expected: string[] = [];
    const names = ['a', 'b c', 'ü', 'node_modules', 'dist', 'x.log', 'y.tmp', 'z.ts', '日本', 'dist2'];
    for (let i = 0; i < 150; i++) {
      const depth = 1 + rng.int(4);
      const segs = Array.from({ length: depth }, () => names[rng.int(names.length)]!);
      segs[segs.length - 1] = `${segs[segs.length - 1]}-${i}.txt`;
      const rel = segs.join('/');
      // a file may not live where a folder of the same path already is (and vice versa): names are unique by the suffix
      await put(src, rel, `content ${i} ${rel}`);
      const inModules = segs.slice(0, -1).includes('node_modules');
      const excluded = segs[0] === 'dist' || (!inModules && (rel.endsWith('.log') || rel.endsWith('.tmp')));
      if (!excluded) expected.push(rel);
    }
    const dst = path.join(base, 'dst');
    await copySeed(src, dst);
    const files = (await listing(dst)).filter((e) => !e.endsWith('/'));
    expect(files, `seed ${seed}`).toEqual([...expected].sort());
    for (const rel of expected) expect(await fsp.readFile(path.join(dst, rel), 'utf8'), `seed ${seed}: ${rel}`).toBe(await fsp.readFile(path.join(src, rel), 'utf8'));
  });

  // (Windows: creating and copying 2 × 20k files through NTFS and the virus scanner takes minutes, not seconds)
  it('one folder with very many entries: no event-loop turn does much work, and every file arrives', { timeout: WIN ? 300_000 : 30_000 }, async () => {
    // (a flat folder used to queue a task per entry in one synchronous loop: 100k entries → ~0.7 s stalls)
    const cpu = (process as { threadCpuUsage?: () => { user: number; system: number } }).threadCpuUsage;
    const base = await tmp();
    const src = path.join(base, 'src');
    const dir = path.join(src, 'node_modules', 'flat');
    await fsp.mkdir(dir, { recursive: true });
    const N = 20000;
    for (let i = 0; i < N; i += 500) await Promise.all(Array.from({ length: Math.min(500, N - i) }, (_, k) => fsp.writeFile(path.join(dir, `f${i + k}.js`), 'x')));
    // CPU time of this thread between two timer turns = the work done in one turn (not wall time: a loaded
    // machine that deschedules the test does not count)
    const now = () => (cpu ? (cpu().user + cpu().system) / 1000 : performance.now());
    let worst = 0;
    let last = now();
    const timer = setInterval(() => {
      const t = now();
      worst = Math.max(worst, t - last);
      last = t;
    }, 1);
    try {
      const res = await copySeed(src, path.join(base, 'dst'));
      expect(res.files).toBe(N);
    } finally {
      clearInterval(timer);
    }
    expect((await fsp.readdir(path.join(base, 'dst', 'node_modules', 'flat'))).length).toBe(N);
    expect(worst).toBeLessThan(60);
  });

  it('a large tree copies without blocking the event loop', async () => {
    const base = await tmp();
    const src = path.join(base, 'src');
    const payload = Buffer.alloc(2048, 7);
    for (let d = 0; d < 40; d++) {
      const dir = path.join(src, 'node_modules', `pkg-${d}`, 'lib');
      await fsp.mkdir(dir, { recursive: true });
      await Promise.all(Array.from({ length: 50 }, (_, f) => fsp.writeFile(path.join(dir, `f${f}.js`), payload)));
    }
    let maxGap = 0;
    let last = performance.now();
    let ticks = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      maxGap = Math.max(maxGap, now - last);
      last = now;
      ticks++;
    }, 5);
    try {
      const started = performance.now();
      const res = await copySeed(src, path.join(base, 'dst'));
      const took = performance.now() - started;
      expect(res.files).toBe(2000);
      // the loop kept turning during the copy: timers fired and no single turn took long
      if (took > 100) expect(ticks).toBeGreaterThan(2);
      expect(maxGap).toBeLessThan(250);
    } finally {
      clearInterval(timer);
    }
  });
});
