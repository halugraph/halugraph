import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Mutex, atomicWrite, copyDir, ensureDir, exists, isTempFile, readTextIfExists, rmrf, sha1, walkFiles } from './fsutil';

const tmpDirs: string[] = [];
async function tmp(prefix = 'vg-fsutil-'): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => fsp.rm(d, { recursive: true, force: true })));
});

async function mode(file: string): Promise<number> {
  return (await fsp.stat(file)).mode & 0o777;
}

describe('sha1', () => {
  it('hashes strings and buffers identically (hex)', () => {
    expect(sha1('abc')).toBe('a9993e364706816aba3e25717850c26c9cd0d89d');
    expect(sha1(Buffer.from('abc'))).toBe('a9993e364706816aba3e25717850c26c9cd0d89d');
    expect(sha1('')).toBe('da39a3ee5e6b4b0d3255bfef95601890afd80709');
    expect(sha1('ü')).toBe(sha1(Buffer.from('ü', 'utf8')));
  });
});

describe('atomicWrite', () => {
  it('creates parent folders and writes the content', async () => {
    const dir = await tmp('vg fs ü-');
    const file = path.join(dir, 'a b', 'ü', 'x.yml');
    await atomicWrite(file, 'hello ü\n');
    expect(await fsp.readFile(file, 'utf8')).toBe('hello ü\n');
  });

  it('overwrites existing files and leaves no temp files behind', async () => {
    const dir = await tmp();
    const file = path.join(dir, 'x.txt');
    await atomicWrite(file, 'one');
    await atomicWrite(file, Buffer.from('two'));
    expect(await fsp.readFile(file, 'utf8')).toBe('two');
    expect(await fsp.readdir(dir)).toEqual(['x.txt']);
  });

  it('writes empty content', async () => {
    const dir = await tmp();
    await atomicWrite(path.join(dir, 'e'), '');
    expect(await fsp.readFile(path.join(dir, 'e'), 'utf8')).toBe('');
  });

  it('keeps the permission bits of the file it replaces', async () => {
    const dir = await tmp();
    const file = path.join(dir, 'tool');
    await fsp.writeFile(file, '#!/bin/sh\n');
    await fsp.chmod(file, 0o755);
    await atomicWrite(file, '#!/bin/sh\necho hi\n');
    expect(await mode(file)).toBe(0o755);
  });

  it('never exposes a partially written file under concurrent writers', async () => {
    const dir = await tmp();
    const file = path.join(dir, 'race.txt');
    const contents = Array.from({ length: 25 }, (_, i) => String(i).repeat(20000 + i));
    await Promise.all(contents.map((c) => atomicWrite(file, c)));
    expect(contents).toContain(await fsp.readFile(file, 'utf8'));
    expect(await fsp.readdir(dir)).toEqual(['race.txt']);
  });

  it('cleans up its temp file when the rename fails', async () => {
    const dir = await tmp();
    const target = path.join(dir, 'isdir');
    await fsp.mkdir(path.join(target, 'child'), { recursive: true });
    await expect(atomicWrite(target, 'x')).rejects.toThrow();
    expect(await fsp.readdir(dir)).toEqual(['isdir']);
  });

  it('writes files whose names are close to the 255-byte limit (the temp name stays short)', async () => {
    const dir = await tmp();
    const file = path.join(dir, `${'g'.repeat(246)}.yml`); // 250 bytes
    await atomicWrite(file, 'long');
    expect(await fsp.readFile(file, 'utf8')).toBe('long');
    expect(await fsp.readdir(dir)).toEqual([path.basename(file)]);
  });

  it('uses temp names the watcher ignores', async () => {
    // the temp name is a dotfile ending with .tmp in the same directory
    expect(isTempFile('.x.yml.1234.abcd.tmp')).toBe(true);
  });
});

describe('isTempFile', () => {
  it.each([
    ['.main.yml.123.abc.tmp', true],
    ['main.yml.tmp', true],
    ['main.yml~', true],
    ['.main.yml.swp', true],
    ['.main.yml.swx', true],
    ['#main.yml#', true],
    ['.#main.yml', true],
    ['main.yml', false],
    ['my tmp.yml', false],
    ['tmp.yaml', false],
  ])('%j → %s', (name, expected) => {
    expect(isTempFile(name)).toBe(expected);
  });
});

describe('exists / ensureDir / rmrf / readTextIfExists', () => {
  it('reports files and directories, false for missing', async () => {
    const dir = await tmp();
    await fsp.writeFile(path.join(dir, 'f'), 'x');
    expect(await exists(dir)).toBe(true);
    expect(await exists(path.join(dir, 'f'))).toBe(true);
    expect(await exists(path.join(dir, 'nope'))).toBe(false);
    expect(await exists(path.join(dir, 'f', 'below-a-file'))).toBe(false);
  });

  it('ensureDir is idempotent', async () => {
    const dir = await tmp();
    await ensureDir(path.join(dir, 'a', 'b'));
    await ensureDir(path.join(dir, 'a', 'b'));
    expect(await exists(path.join(dir, 'a', 'b'))).toBe(true);
  });

  it('rmrf removes trees and ignores missing paths', async () => {
    const dir = await tmp();
    await fsp.mkdir(path.join(dir, 'a', 'b', 'c'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'a', 'b', 'c', 'f'), 'x');
    await rmrf(path.join(dir, 'a'));
    expect(await exists(path.join(dir, 'a'))).toBe(false);
    await rmrf(path.join(dir, 'a'));
    await rmrf(path.join(dir, 'never'));
  });

  it('readTextIfExists returns null for missing files', async () => {
    const dir = await tmp();
    await fsp.writeFile(path.join(dir, 'f'), 'ü');
    expect(await readTextIfExists(path.join(dir, 'f'))).toBe('ü');
    expect(await readTextIfExists(path.join(dir, 'missing'))).toBeNull();
    expect(await readTextIfExists(dir)).toBeNull();
  });
});

describe('copyDir', () => {
  async function makeTree(): Promise<string> {
    const src = await tmp('vg src ü-');
    await fsp.mkdir(path.join(src, 'a b', 'c'), { recursive: true });
    await fsp.mkdir(path.join(src, 'empty'), { recursive: true });
    await fsp.writeFile(path.join(src, 'top.txt'), 'top');
    await fsp.writeFile(path.join(src, 'a b', 'c', 'deep ü.txt'), 'deep');
    await fsp.writeFile(path.join(src, 'run.sh'), '#!/bin/sh\n');
    await fsp.chmod(path.join(src, 'run.sh'), 0o755);
    return src;
  }

  it('copies recursively (incl. empty folders) and preserves exec bits', async () => {
    const src = await makeTree();
    const dst = path.join(await tmp(), 'out dir');
    const copied = await copyDir(src, dst);
    expect(copied).toEqual(['a b/c/deep ü.txt', 'run.sh', 'top.txt']);
    expect(await fsp.readFile(path.join(dst, 'a b', 'c', 'deep ü.txt'), 'utf8')).toBe('deep');
    expect(await mode(path.join(dst, 'run.sh'))).toBe(0o755);
    expect(await exists(path.join(dst, 'empty'))).toBe(true);
  });

  it('overwrites by default and skips existing files with overwrite: false', async () => {
    const src = await makeTree();
    const dst = await tmp();
    await fsp.writeFile(path.join(dst, 'top.txt'), 'mine');
    await copyDir(src, dst, { overwrite: false });
    expect(await fsp.readFile(path.join(dst, 'top.txt'), 'utf8')).toBe('mine');
    await copyDir(src, dst);
    expect(await fsp.readFile(path.join(dst, 'top.txt'), 'utf8')).toBe('top');
  });

  it('applies a filter on posix relative paths (directories filtered prune their subtree)', async () => {
    const src = await makeTree();
    const dst = await tmp();
    const copied = await copyDir(src, dst, { filter: (rel) => !rel.startsWith('a b') });
    expect(copied).toEqual(['run.sh', 'top.txt']);
    expect(await exists(path.join(dst, 'a b'))).toBe(false);
  });

  it('copies symlinks to files as regular files and skips dangling ones', async () => {
    const src = await tmp();
    await fsp.writeFile(path.join(src, 'real'), 'r');
    await fsp.symlink(path.join(src, 'real'), path.join(src, 'link'));
    await fsp.symlink(path.join(src, 'gone'), path.join(src, 'dangling'));
    const dst = await tmp();
    const copied = await copyDir(src, dst);
    expect(copied).toEqual(['link', 'real']);
    expect((await fsp.lstat(path.join(dst, 'link'))).isFile()).toBe(true);
  });

  it('rejects when the source is missing', async () => {
    const dst = await tmp();
    await expect(copyDir(path.join(dst, 'missing'), path.join(dst, 'x'))).rejects.toThrow();
  });
});

describe('walkFiles', () => {
  it('lists files recursively as sorted posix paths, skipping dotfiles and temp files by default', async () => {
    const dir = await tmp();
    await fsp.mkdir(path.join(dir, 'z', 'y'), { recursive: true });
    await fsp.mkdir(path.join(dir, '.git'), { recursive: true });
    await fsp.writeFile(path.join(dir, '.git', 'HEAD'), 'x');
    await fsp.writeFile(path.join(dir, 'b.yml'), 'x');
    await fsp.writeFile(path.join(dir, 'A.yml'), 'x');
    await fsp.writeFile(path.join(dir, '.hidden.yml'), 'x');
    await fsp.writeFile(path.join(dir, '.b.yml.1.2.tmp'), 'x');
    await fsp.writeFile(path.join(dir, 'b.yml~'), 'x');
    await fsp.writeFile(path.join(dir, 'z', 'y', 'deep.yaml'), 'x');
    expect(await walkFiles(dir)).toEqual(['A.yml', 'b.yml', 'z/y/deep.yaml']);
    expect(await walkFiles(dir, { includeHidden: true })).toContain('.git/HEAD');
  });

  it('returns [] for a missing directory', async () => {
    const dir = await tmp();
    expect(await walkFiles(path.join(dir, 'missing'))).toEqual([]);
  });
});

describe('Mutex', () => {
  it('runs tasks one at a time in call order and propagates results / errors', async () => {
    const m = new Mutex();
    const log: string[] = [];
    let active = 0;
    const task = (name: string, ms: number, fail = false) =>
      m.run(async () => {
        active++;
        expect(active).toBe(1);
        log.push(`start ${name}`);
        await new Promise((r) => setTimeout(r, ms));
        log.push(`end ${name}`);
        active--;
        if (fail) throw new Error(name);
        return name;
      });
    const results = await Promise.allSettled([task('a', 20), task('b', 1, true), task('c', 5)]);
    expect(results.map((r) => (r.status === 'fulfilled' ? r.value : (r.reason as Error).message))).toEqual(['a', 'b', 'c']);
    expect(results[1].status).toBe('rejected');
    expect(log).toEqual(['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
  });

  it('supports synchronous task functions and exposes whether it is busy', async () => {
    const m = new Mutex();
    expect(m.busy).toBe(false);
    const p = m.run(() => 42);
    expect(m.busy).toBe(true);
    expect(await p).toBe(42);
    expect(m.busy).toBe(false);
  });

  it('counts the tasks waiting behind the running one (a barrier for tests: "X is queued now")', async () => {
    const m = new Mutex();
    expect(m.waiting).toBe(0);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const first = m.run(() => gate);
    expect(m.waiting).toBe(0);
    const second = m.run(() => 'b');
    const third = m.run(() => 'c');
    expect(m.waiting).toBe(2);
    release();
    await first;
    expect(await second).toBe('b');
    expect(await third).toBe('c');
    await Promise.resolve();
    expect(m.waiting).toBe(0);
    expect(m.busy).toBe(false);
  });
});

describe('atomicWrite vs. concurrent folder removal', () => {
  it('recreates a parent folder removed while writing', async () => {
    const dir = await tmp();
    const sub = path.join(dir, 'sub');
    const writes: Promise<void>[] = [];
    for (let i = 0; i < 30; i++) {
      writes.push(atomicWrite(path.join(sub, `f${i}.txt`), 'x'));
      // try to remove the (possibly still empty) folder in between
      void fsp.rmdir(sub).catch(() => undefined);
    }
    await Promise.all(writes);
    expect((await fsp.readdir(sub)).length).toBe(30);
  });
});
