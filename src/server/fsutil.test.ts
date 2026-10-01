import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Mutex,
  TRANSIENT_RETRY_DELAYS_MS,
  atomicWrite,
  copyDir,
  ensureDir,
  exists,
  isTempFile,
  readTextIfExists,
  renameRetrying,
  retryTransient,
  rmrf,
  rmrfRetryDelay,
  sha1,
  transientRetryDelay,
  walkFiles,
} from './fsutil';

const WIN = process.platform === 'win32';

const tmpDirs: string[] = [];
async function tmp(prefix = 'hlg-fsutil-'): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => rmrf(d)));
});

/** An fs error with a code, like the ones Node throws. */
function fsError(code: string, syscall = 'rename'): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: operation failed, ${syscall}`), { code, syscall });
}

/** An fs call that always fails with `code`, counting its calls. */
function alwaysFailing(code: string): { fail: () => Promise<never>; calls: () => number } {
  let n = 0;
  return {
    fail: async () => {
      n++;
      throw fsError(code);
    },
    calls: () => n,
  };
}

/** Records the waits instead of waiting. */
function recordingSleep(): { sleep: (ms: number) => Promise<void>; waits: number[] } {
  const waits: number[] = [];
  return { waits, sleep: async (ms: number) => void waits.push(ms) };
}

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
    const dir = await tmp('hlg fs ü-');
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

  it.runIf(!WIN)('POSIX: keeps the permission bits of the file it replaces', async () => {
    const dir = await tmp();
    const file = path.join(dir, 'tool');
    await fsp.writeFile(file, '#!/bin/sh\n');
    await fsp.chmod(file, 0o755);
    await atomicWrite(file, '#!/bin/sh\necho hi\n');
    expect(await mode(file)).toBe(0o755);
  });

  it.runIf(WIN)('Windows: no permission bits to keep — replacing a file (chmod 755 is a no-op there) works and leaves it writable', async () => {
    const dir = await tmp();
    const file = path.join(dir, 'tool');
    await fsp.writeFile(file, '#!/bin/sh\n');
    await fsp.chmod(file, 0o755);
    await atomicWrite(file, '#!/bin/sh\necho hi\n');
    expect(await fsp.readFile(file, 'utf8')).toBe('#!/bin/sh\necho hi\n');
    expect(await mode(file)).toBe(0o666);
  });

  // Decision (spec §10): a read-only file is replaced like on POSIX (rename in a writable folder replaces a
  // 0444 file there, and atomicWrite keeps its mode) — and like fs.rm, which deletes read-only files on
  // Windows too. Windows refuses to rename onto a file with the read-only attribute, so atomicWrite clears
  // it for the rename and sets it again: the file stays read-only for every other program.
  it('a read-only file is replaced and stays read-only (POSIX: mode 0444 kept; Windows: the attribute is cleared for the rename and set again)', async () => {
    const dir = await tmp();
    const file = path.join(dir, 'locked.yml');
    await fsp.writeFile(file, 'old');
    await fsp.chmod(file, 0o444); // Windows: the read-only attribute
    try {
      await atomicWrite(file, 'new');
      expect(await fsp.readFile(file, 'utf8')).toBe('new');
      expect(await mode(file)).toBe(0o444);
      expect(await fsp.readdir(dir)).toEqual(['locked.yml']);
    } finally {
      await fsp.chmod(file, 0o666);
    }
  });

  it('a read-only file whose replacement fails keeps its content and its read-only state (win32 policy, injected rename)', async () => {
    const dir = await tmp();
    const file = path.join(dir, 'locked.yml');
    await fsp.writeFile(file, 'old');
    await fsp.chmod(file, 0o444);
    const rename = alwaysFailing('EBUSY');
    const { sleep } = recordingSleep();
    try {
      await expect(atomicWrite(file, 'new', { platform: 'win32', fs: { rename: rename.fail }, sleep })).rejects.toMatchObject({ code: 'EBUSY' });
      expect(rename.calls()).toBe(TRANSIENT_RETRY_DELAYS_MS.length + 1);
      expect(await fsp.readFile(file, 'utf8')).toBe('old');
      expect(await mode(file)).toBe(0o444);
      expect(await fsp.readdir(dir)).toEqual(['locked.yml']);
    } finally {
      await fsp.chmod(file, 0o666);
    }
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
    const src = await tmp('hlg src ü-');
    await fsp.mkdir(path.join(src, 'a b', 'c'), { recursive: true });
    await fsp.mkdir(path.join(src, 'empty'), { recursive: true });
    await fsp.writeFile(path.join(src, 'top.txt'), 'top');
    await fsp.writeFile(path.join(src, 'a b', 'c', 'deep ü.txt'), 'deep');
    await fsp.writeFile(path.join(src, 'run.sh'), '#!/bin/sh\n');
    await fsp.chmod(path.join(src, 'run.sh'), 0o755);
    return src;
  }

  it('copies recursively (incl. empty folders) and preserves exec bits (POSIX; Windows has none: the copy is 0o666)', async () => {
    const src = await makeTree();
    const dst = path.join(await tmp(), 'out dir');
    const copied = await copyDir(src, dst);
    expect(copied).toEqual(['a b/c/deep ü.txt', 'run.sh', 'top.txt']);
    expect(await fsp.readFile(path.join(dst, 'a b', 'c', 'deep ü.txt'), 'utf8')).toBe('deep');
    expect(await mode(path.join(dst, 'run.sh'))).toBe(WIN ? 0o666 : 0o755);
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

  // Node 22.20 on Windows: fs.cpSync(…, { recursive: true }) copies NOTHING (no error) into a destination
  // whose path has non-ASCII characters, and a non-ASCII SOURCE kills the process (exit 9, no exception) —
  // measured on real Windows (spec §10). copyDir is our own readdir + copyFile walk: it must work there.
  it.each(['Ünïcode dst', '日本語 プロジェクト', 'emoji 😀 dst'])('copies into a destination named %j, from a non-ASCII source (Windows: fs.cpSync would not)', async (name) => {
    const src = await makeTree();
    const dst = path.join(await tmp('hlg dst ü-'), name, 'nested ü');
    expect(await copyDir(src, dst)).toEqual(['a b/c/deep ü.txt', 'run.sh', 'top.txt']);
    expect(await fsp.readFile(path.join(dst, 'a b', 'c', 'deep ü.txt'), 'utf8')).toBe('deep');
    expect(await exists(path.join(dst, 'empty'))).toBe(true);
  });

  it('the server never copies trees with fs.cp / fs.cpSync (broken for non-ASCII paths on Windows, see above) — copyDir instead', async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const sources = (await fsp.readdir(dir)).filter((f) => /\.(ts|mjs|js)$/.test(f) && !/\.test\.ts$/.test(f));
    expect(sources.length).toBeGreaterThan(10);
    const offenders: string[] = [];
    for (const f of sources) {
      const text = await fsp.readFile(path.join(dir, f), 'utf8');
      text.split('\n').forEach((line, i) => {
        if (/\bcpSync\s*\(|\b(fs|fsp|promises)\.cp\s*\(|\bimport\s*\{[^}]*\bcp(Sync)?\b[^}]*\}\s*from\s*['"](node:)?fs/.test(line)) offenders.push(`${f}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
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

describe('transient failures on Windows (antivirus, indexers, readers holding a file)', () => {
  it('transientRetryDelay: win32 retries EPERM / EBUSY / EACCES with a bounded backoff; POSIX never retries', () => {
    for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
      const delays: number[] = [];
      for (let attempt = 0; ; attempt++) {
        const d = transientRetryDelay(code, attempt, 'win32');
        if (d === null) break;
        delays.push(d);
      }
      expect(delays, code).toEqual([...TRANSIENT_RETRY_DELAYS_MS]);
      for (const platform of ['linux', 'darwin'] as const) expect(transientRetryDelay(code, 0, platform), `${code} ${platform}`).toBeNull();
    }
    // increasing, capped, bounded in total
    for (let i = 1; i < TRANSIENT_RETRY_DELAYS_MS.length; i++) expect(TRANSIENT_RETRY_DELAYS_MS[i]).toBeGreaterThanOrEqual(TRANSIENT_RETRY_DELAYS_MS[i - 1]);
    expect(Math.max(...TRANSIENT_RETRY_DELAYS_MS)).toBeLessThanOrEqual(250);
    const total = TRANSIENT_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThanOrEqual(2000);
    expect(total).toBeLessThanOrEqual(3000);
    for (const code of ['ENOENT', 'EEXIST', 'EISDIR', 'ENOTEMPTY', 'EXDEV', undefined]) expect(transientRetryDelay(code, 0, 'win32'), String(code)).toBeNull();
    for (const attempt of [-1, 1.5, Number.NaN, TRANSIENT_RETRY_DELAYS_MS.length]) expect(transientRetryDelay('EPERM', attempt, 'win32'), String(attempt)).toBeNull();
  });

  it('renameRetrying: a rename that fails with EPERM / EBUSY / EACCES a few times lands (win32 policy), waiting the documented delays', async () => {
    const dir = await tmp();
    for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
      const from = path.join(dir, `from-${code}`);
      const to = path.join(dir, `to ${code} ü`);
      await fsp.writeFile(from, code);
      let calls = 0;
      const { sleep, waits } = recordingSleep();
      await renameRetrying(from, to, {
        platform: 'win32',
        sleep,
        fs: {
          rename: async (a, b) => {
            if (++calls <= 3) throw fsError(code);
            await fsp.rename(a, b);
          },
        },
      });
      expect(calls, code).toBe(4);
      expect(waits, code).toEqual(TRANSIENT_RETRY_DELAYS_MS.slice(0, 3));
      expect(await fsp.readFile(to, 'utf8')).toBe(code);
    }
  });

  it('renameRetrying: POSIX fails at once; win32 gives up after the last delay with the original error', async () => {
    const dir = await tmp();
    await fsp.writeFile(path.join(dir, 'a'), 'a');
    for (const platform of ['linux', 'darwin'] as const) {
      const rename = alwaysFailing('EPERM');
      const { sleep, waits } = recordingSleep();
      await expect(renameRetrying(path.join(dir, 'a'), path.join(dir, 'b'), { platform, sleep, fs: { rename: rename.fail } }), platform).rejects.toMatchObject({ code: 'EPERM' });
      expect([rename.calls(), waits], platform).toEqual([1, []]);
    }
    const rename = alwaysFailing('EBUSY');
    const { sleep, waits } = recordingSleep();
    await expect(renameRetrying(path.join(dir, 'a'), path.join(dir, 'b'), { platform: 'win32', sleep, fs: { rename: rename.fail } })).rejects.toMatchObject({ code: 'EBUSY' });
    expect(rename.calls()).toBe(TRANSIENT_RETRY_DELAYS_MS.length + 1);
    expect(waits).toEqual([...TRANSIENT_RETRY_DELAYS_MS]);
  });

  it('renameRetrying: never retries onto an existing folder or a read-only file (Windows reports those as EPERM too)', async () => {
    const dir = await tmp();
    await fsp.mkdir(path.join(dir, 'folder'));
    await fsp.writeFile(path.join(dir, 'ro'), 'ro');
    await fsp.chmod(path.join(dir, 'ro'), 0o444);
    try {
      for (const target of ['folder', 'ro']) {
        const rename = alwaysFailing('EPERM');
        const { sleep, waits } = recordingSleep();
        await expect(renameRetrying(path.join(dir, 'x'), path.join(dir, target), { platform: 'win32', sleep, fs: { rename: rename.fail } })).rejects.toMatchObject({ code: 'EPERM' });
        expect([rename.calls(), waits], target).toEqual([1, []]);
      }
    } finally {
      await fsp.chmod(path.join(dir, 'ro'), 0o644);
    }
  });

  it('retryTransient: other errors are not retried, and the result of a later attempt is returned', async () => {
    const { sleep, waits } = recordingSleep();
    const missing = alwaysFailing('ENOENT');
    await expect(retryTransient(missing.fail, { platform: 'win32', sleep })).rejects.toMatchObject({ code: 'ENOENT' });
    expect([missing.calls(), waits]).toEqual([1, []]);
    let m = 0;
    expect(await retryTransient(async () => (++m < 3 ? Promise.reject(fsError('EACCES')) : 'ok'), { platform: 'win32', sleep })).toBe('ok');
    expect(waits).toEqual(TRANSIENT_RETRY_DELAYS_MS.slice(0, 2));
    await expect(retryTransient(() => Promise.reject(new Error('no code')), { platform: 'win32', sleep })).rejects.toThrow('no code');
  });

  it('atomicWrite (win32 policy): a transiently locked target and a folder still being deleted (mkdir EPERM) are retried; the temp file is gone', async () => {
    const dir = await tmp('hlg fs ü-');
    const file = path.join(dir, 'sub dir', 'graph ✨.yml');
    let renames = 0;
    let mkdirs = 0;
    const { sleep, waits } = recordingSleep();
    await atomicWrite(file, 'content ü', {
      platform: 'win32',
      sleep,
      fs: {
        mkdir: async (d, o) => {
          if (++mkdirs === 1) throw fsError('EPERM', 'mkdir');
          return fsp.mkdir(d, o);
        },
        rename: async (a, b) => {
          if (++renames <= 2) throw fsError('EBUSY');
          await fsp.rename(a, b);
        },
      },
    });
    expect(await fsp.readFile(file, 'utf8')).toBe('content ü');
    expect(await fsp.readdir(path.dirname(file))).toEqual(['graph ✨.yml']);
    expect(waits).toEqual([TRANSIENT_RETRY_DELAYS_MS[0], TRANSIENT_RETRY_DELAYS_MS[0], TRANSIENT_RETRY_DELAYS_MS[1]]);
  });

  it('atomicWrite: a rename that keeps failing rejects with its error and removes the temp file', async () => {
    const dir = await tmp();
    const file = path.join(dir, 'x.yml');
    await fsp.writeFile(file, 'old');
    const { sleep } = recordingSleep();
    await expect(atomicWrite(file, 'new', { platform: 'win32', sleep, fs: { rename: () => Promise.reject(fsError('EACCES')) } })).rejects.toMatchObject({ code: 'EACCES' });
    expect(await fsp.readdir(dir)).toEqual(['x.yml']);
    expect(await fsp.readFile(file, 'utf8')).toBe('old');
  });

  it('rmrfRetryDelay: ENOTEMPTY / EBUSY (a writer adding a file meanwhile) everywhere; EPERM / EACCES on win32 only', () => {
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      for (const code of ['ENOTEMPTY', 'EBUSY']) expect(rmrfRetryDelay(code, 0, platform), `${code} ${platform}`).toBe(TRANSIENT_RETRY_DELAYS_MS[0]);
      for (const code of ['EPERM', 'EACCES']) expect(rmrfRetryDelay(code, 0, platform), `${code} ${platform}`).toBe(platform === 'win32' ? TRANSIENT_RETRY_DELAYS_MS[0] : null);
      expect(rmrfRetryDelay('ENOTEMPTY', TRANSIENT_RETRY_DELAYS_MS.length, platform)).toBeNull();
      expect(rmrfRetryDelay('EIO', 0, platform)).toBeNull();
    }
  });

  it('rmrf retries the whole removal (bounded), never per entry', async () => {
    const dir = await tmp();
    await fsp.mkdir(path.join(dir, 'a', 'b', 'c'), { recursive: true });
    let calls = 0;
    const { sleep, waits } = recordingSleep();
    await rmrf(path.join(dir, 'a'), {
      platform: 'linux',
      sleep,
      rm: async (p) => {
        if (++calls <= 2) throw fsError('ENOTEMPTY', 'rmdir');
        await fsp.rm(p, { recursive: true, force: true });
      },
    });
    expect([calls, waits]).toEqual([3, TRANSIENT_RETRY_DELAYS_MS.slice(0, 2)]);
    expect(await exists(path.join(dir, 'a'))).toBe(false);
    const locked = alwaysFailing('EBUSY');
    const rec = recordingSleep();
    await expect(rmrf(dir, { platform: 'win32', sleep: rec.sleep, rm: locked.fail })).rejects.toMatchObject({ code: 'EBUSY' });
    expect(locked.calls()).toBe(TRANSIENT_RETRY_DELAYS_MS.length + 1);
    const denied = alwaysFailing('EACCES');
    await expect(rmrf(dir, { platform: 'linux', sleep: rec.sleep, rm: denied.fail })).rejects.toMatchObject({ code: 'EACCES' });
    expect(denied.calls()).toBe(1);
  });

  it.runIf(WIN)('Windows: a deep folder a process works in (its current folder) makes rmrf give up in seconds, not minutes (Node\'s maxRetries would retry per entry)', { timeout: 30_000 }, async () => {
    const dir = await tmp();
    const deep = path.join(dir, 'trash', 'node_modules', 'pkg', 'lib', 'locked');
    await fsp.mkdir(deep, { recursive: true });
    await fsp.writeFile(path.join(deep, 'f.js'), 'x');
    const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1e6)'], { cwd: deep, stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise<void>((resolve) => child.stdout!.once('data', () => resolve()));
    try {
      const started = Date.now();
      await expect(rmrf(path.join(dir, 'trash'))).rejects.toMatchObject({ code: 'EBUSY' });
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(await exists(deep)).toBe(true);
    } finally {
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.kill();
      await exited;
    }
    await rmrf(path.join(dir, 'trash')); // gone once the process is
    expect(await exists(path.join(dir, 'trash'))).toBe(false);
  });

  it('ensureDir / rmrf on the real platform: a tree removed while being written to is recreated, and rmrf clears it', async () => {
    const dir = await tmp();
    const deep = path.join(dir, 'a', 'b', 'c');
    await Promise.all([ensureDir(deep), ensureDir(deep), ensureDir(path.join(dir, 'a', 'x'))]);
    expect(await exists(deep)).toBe(true);
    for (let i = 0; i < 20; i++) await fsp.writeFile(path.join(deep, `f${i}`), 'x');
    await rmrf(path.join(dir, 'a'));
    expect(await fsp.readdir(dir)).toEqual([]);
  });
});
