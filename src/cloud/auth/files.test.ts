import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnNodeWatched } from '../../server/testSpawn';
import { cleanText, dropToDataOwner, ensurePrivateDir, KeyedMutex, ownerToApply, readIfExists, removeIfExists, withFileLock, writeFileAtomic, type PrivilegeOps } from './files';
import { fakePrivileges } from './testPrivileges';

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

  const boot = () => fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const LINUX = process.platform === 'linux';

  it.runIf(LINUX)('a lock names its process so that a reused pid is told apart: another boot, another start time, an empty file (a power cut)', async () => {
    const lock = path.join(dir, '.lock');
    const content = await withFileLock(lock, async () => fs.readFileSync(lock, 'utf8'));
    expect(content).toMatch(new RegExp(`^${process.pid} ${boot()} \\d+\\n$`));
    const start = content.trim().split(' ')[2];
    // the test runner's parent runs, but it is not the process these locks name
    for (const left of [`${process.ppid} 00000000-0000-4000-8000-000000000000 ${start}\n`, `${process.ppid} ${boot()} 1\n`, '']) {
      fs.writeFileSync(lock, left);
      expect(await withFileLock(lock, async () => 'ok', { timeoutMs: 200 }), left).toBe('ok');
    }
    // the process itself, or text no release writes: held
    const stat = fs.readFileSync(`/proc/${process.ppid}/stat`, 'utf8');
    const theirs = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    for (const held of [`${process.ppid} ${boot()} ${theirs}\n`, String(process.ppid), 'something else']) {
      fs.writeFileSync(lock, held);
      await expect(withFileLock(lock, async () => 'never', { timeoutMs: 60 }), held).rejects.toThrow(/timed out/);
      expect(fs.readFileSync(lock, 'utf8')).toBe(held);
    }
  });

  it('a stale lock that somebody else took over meanwhile is theirs: it is never removed', async () => {
    const lock = path.join(dir, '.lock');
    fs.writeFileSync(lock, '4242424');
    let seen = 0;
    const run = withFileLock(lock, async () => 'never', {
      isAlive: (pid) => pid === 1,
      timeoutMs: 60,
      onStaleForTests: () => {
        if (seen++ > 0) return;
        fs.unlinkSync(lock);
        fs.writeFileSync(lock, '1');
      },
    });
    await expect(run).rejects.toThrow(/held by pid 1\)/);
    expect([seen, fs.readFileSync(lock, 'utf8'), fs.readdirSync(dir)]).toEqual([1, '1', ['.lock']]);
  });

  it('a takeover that was cut short is taken over too', async () => {
    const lock = path.join(dir, '.lock');
    fs.writeFileSync(lock, '4242424');
    const claims = () => fs.readdirSync(dir).filter((n) => n !== '.lock');
    // die between the claim and the removal: the claim stays, held by a process that is gone
    await expect(withFileLock(lock, async () => 'never', { isAlive: () => false, onClaimedForTests: () => Promise.reject(new Error('killed')) })).rejects.toThrow('killed');
    const [claim] = claims();
    expect(claim).toBeDefined();
    fs.writeFileSync(path.join(dir, claim), '4242425');
    expect(await withFileLock(lock, async () => 'ok', { isAlive: () => false })).toBe('ok');
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('processes that find the same stale lock never hold it together', async () => {
    const script = path.join(import.meta.dirname, 'testLockHolder.ts');
    const log = path.join(dir, 'log');
    fs.writeFileSync(log, '');
    const N = 4;
    const ROUNDS = 25;
    const children = Array.from({ length: N }, () => spawnNodeWatched(['--import', 'tsx', script, dir, String(ROUNDS), String(N)]));
    const codes = await Promise.all(children.map((c) => new Promise((r) => c.on('close', r))));
    expect(codes).toEqual(Array(N).fill(0));
    const lines = fs.readFileSync(log, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(2 * N * ROUNDS);
    for (let i = 0; i < lines.length; i += 2) expect(lines[i + 1], `line ${i}`).toBe(lines[i].replace('in', 'out'));
  }, 90_000);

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

describe.skipIf(WIN)('the root host CLI drops to the data folder’s owner (D6, finding #11) — cloud mode is Linux-only (spec §13)', () => {
  it('as root: setgroups, setgid, setuid to the owner of data_dir, in that order, for good', async () => {
    const st = fs.statSync(dir);
    const ops = fakePrivileges(0);
    expect(await dropToDataOwner(dir, ops)).toEqual({ uid: st.uid, gid: st.gid });
    if (st.uid === 0) return; // the tests run as root: the data folder is root's, nothing to become (checked below)
    expect(ops.calls).toEqual([`setgroups ${st.gid}`, `setgid ${st.gid}`, `setuid ${st.uid}`]);
  });

  it('not root: nothing to drop', async () => {
    const ops = fakePrivileges(1000);
    expect(await dropToDataOwner(dir, ops)).toBeNull();
    expect(ops.calls).toEqual([]);
  });

  it('refuses to go on when the drop did not take, or data_dir is missing or not a folder', async () => {
    const stuck: PrivilegeOps = { ...fakePrivileges(0), setuid: () => undefined };
    if (fs.statSync(dir).uid !== 0) await expect(dropToDataOwner(dir, stuck)).rejects.toThrow(/could not drop root/);
    await expect(dropToDataOwner(path.join(dir, 'missing'), fakePrivileges(0))).rejects.toThrow(/does not exist/);
    fs.writeFileSync(path.join(dir, 'f'), '');
    await expect(dropToDataOwner(path.join(dir, 'f'), fakePrivileges(0))).rejects.toThrow(/not a folder/);
  });

  it('a folder swapped for a symbolic link between mkdir and chmod is never followed (no chmod of the link target)', async () => {
    const victim = path.join(dir, 'victim');
    fs.writeFileSync(victim, 'x', { mode: 0o644 });
    fs.chmodSync(victim, 0o644);
    const d = path.join(dir, 'new');
    await expect(
      ensurePrivateDir(d, null, {
        afterMkdirForTests: (made) => {
          fs.rmdirSync(made);
          fs.symlinkSync(victim, made);
        },
      }),
    ).rejects.toThrow();
    expect(fs.statSync(victim).mode & 0o777).toBe(0o644);
  });
});

