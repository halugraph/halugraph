import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cleanText, ensurePrivateDir, KeyedMutex, ownerToApply, readIfExists, removeIfExists, withFileLock, writeFileAtomic } from './files';

const WIN = process.platform === 'win32';
let dir: string;
beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-auth-files-'));
});
afterEach(async () => {
  await fsp.rm(dir, { recursive: true, force: true });
});

describe('ownerToApply (pure)', () => {
  it('only root changes owners, and only when they differ', () => {
    const want = { uid: 998, gid: 997 };
    expect(ownerToApply(0, want, { uid: 0, gid: 0 })).toEqual(want);
    expect(ownerToApply(0, want, want)).toBeNull();
    expect(ownerToApply(1000, want, { uid: 1000, gid: 1000 })).toBeNull();
    expect(ownerToApply(undefined, want, { uid: 0, gid: 0 })).toBeNull();
    expect(ownerToApply(0, null, { uid: 0, gid: 0 })).toBeNull();
  });
});

describe.skipIf(WIN)('private files — cloud mode is Linux-only (spec §13)', () => {
  it('creates folders 0700 and files 0600', async () => {
    const d = path.join(dir, 'a b', 'ünï', 'c');
    await ensurePrivateDir(d);
    for (const p of [path.join(dir, 'a b'), path.join(dir, 'a b', 'ünï'), d]) expect(fs.statSync(p).mode & 0o777).toBe(0o700);
    const f = path.join(d, 'x.json');
    await writeFileAtomic(f, '{"a":1}');
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(f, 'utf8')).toBe('{"a":1}');
  });

  it('writes atomically and leaves no temp file behind', async () => {
    const f = path.join(dir, 'p.json');
    await writeFileAtomic(f, 'one');
    await writeFileAtomic(f, 'two');
    expect(fs.readFileSync(f, 'utf8')).toBe('two');
    expect(fs.readdirSync(dir)).toEqual(['p.json']);
  });

  it('a failed write leaves the old file and no temp file', async () => {
    const f = path.join(dir, 'missing-dir', 'p.json');
    await expect(writeFileAtomic(f, 'x')).rejects.toThrow();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('readIfExists / removeIfExists report a missing file instead of throwing', async () => {
    const f = path.join(dir, 'gone');
    expect(await readIfExists(f)).toBeNull();
    expect(await removeIfExists(f)).toBe(false);
    fs.writeFileSync(f, 'x');
    expect((await readIfExists(f))?.toString()).toBe('x');
    expect(await removeIfExists(f)).toBe(true);
    expect(await removeIfExists(f)).toBe(false);
  });
});

describe('KeyedMutex', () => {
  it('serializes per key, runs other keys concurrently, and survives a rejection', async () => {
    const m = new KeyedMutex();
    const log: string[] = [];
    const slow = (k: string, tag: string, ms: number) =>
      m.run(k, async () => {
        log.push(`${tag}+`);
        await new Promise((r) => setTimeout(r, ms));
        log.push(`${tag}-`);
        return tag;
      });
    const a = slow('k', 'a', 20);
    const b = m.run('k', async () => {
      log.push('b');
      throw new Error('boom');
    });
    const c = slow('k', 'c', 1);
    const other = slow('other', 'o', 1);
    await expect(b).rejects.toThrow('boom');
    expect(await Promise.all([a, c, other])).toEqual(['a', 'c', 'o']);
    expect(log.indexOf('a-')).toBeLessThan(log.indexOf('b'));
    expect(log.indexOf('b')).toBeLessThan(log.indexOf('c+'));
    expect(log.indexOf('o+')).toBeLessThan(log.indexOf('a-'));
  });
});

describe.skipIf(WIN)('withFileLock — cloud mode is Linux-only (spec §13)', () => {
  it('serializes concurrent callers in one process', async () => {
    const lock = path.join(dir, '.lock');
    let inside = 0;
    let max = 0;
    await Promise.all(
      Array.from({ length: 8 }, () =>
        withFileLock(lock, async () => {
          inside++;
          max = Math.max(max, inside);
          await new Promise((r) => setTimeout(r, 2));
          inside--;
        }),
      ),
    );
    expect(max).toBe(1);
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('takes over a lock whose pid is gone', async () => {
    const lock = path.join(dir, '.lock');
    fs.writeFileSync(lock, '4242424');
    expect(await withFileLock(lock, async () => 'ok', { isAlive: () => false })).toBe('ok');
  });

  it('waits for a live holder and times out naming it', async () => {
    const lock = path.join(dir, '.lock');
    fs.writeFileSync(lock, '4242424');
    await expect(withFileLock(lock, async () => 'never', { isAlive: () => true, timeoutMs: 60 })).rejects.toThrow(/held by pid 4242424/);
    expect(fs.readFileSync(lock, 'utf8')).toBe('4242424');
  });

  it('releases the lock when the work throws', async () => {
    const lock = path.join(dir, '.lock');
    await expect(withFileLock(lock, async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    expect(fs.existsSync(lock)).toBe(false);
  });
});

describe('cleanText', () => {
  it('removes control characters, trims and caps by code points', () => {
    expect(cleanText('a\u0000b\r\nc\u2028', 10)).toBe('abc');
    expect(cleanText('  ', 10)).toBeUndefined();
    expect(cleanText(42, 10)).toBeUndefined();
    expect(cleanText('🎹'.repeat(5), 3)).toBe('🎹🎹🎹');
  });
});
