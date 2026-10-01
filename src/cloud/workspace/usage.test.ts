import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { removeTree } from '../../server/testSpawn';
import { makeRng } from '../../shared/testHelpers';
import { CachedMeasure, walkUsage } from './usage';

const POSIX = process.platform !== 'win32';
let dir: string;
beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg ws usage é-'));
});
afterEach(async () => {
  await removeTree(dir);
});

/** What the walk must report: st_blocks × 512 of every entry once, the root folder included. */
function expected(root: string): { bytes: number; inodes: number } {
  const seen = new Set<string>();
  let bytes = 0;
  let inodes = 0;
  const visit = (p: string): void => {
    const st = fs.lstatSync(p, { bigint: true });
    const key = `${st.dev}:${st.ino}`;
    if (!seen.has(key)) {
      seen.add(key);
      bytes += Number(st.blocks) * 512;
      inodes++;
    }
    if (st.isDirectory()) for (const n of fs.readdirSync(p)) visit(path.join(p, n));
  };
  visit(root);
  return { bytes, inodes };
}

describe('walkUsage (spec §13.5 plain-dir: st_blocks, hard links once)', () => {
  it('sums allocated blocks of a random tree exactly like a reference walk (seed 11)', async () => {
    const rng = makeRng(11);
    const root = path.join(dir, 'tree');
    const folders = [root];
    await fsp.mkdir(root);
    for (let i = 0; i < 60; i++) {
      const parent = rng.pick(folders);
      if (rng.chance(0.3)) {
        const d = path.join(parent, `d${i} ü`);
        await fsp.mkdir(d);
        folders.push(d);
      } else {
        await fsp.writeFile(path.join(parent, `f${i}.bin`), Buffer.alloc(rng.int(20000), 7));
      }
    }
    const r = await walkUsage(root);
    expect(r).toMatchObject(expected(root));
    expect(r.bytes).toBeGreaterThan(0);
  });
  it.skipIf(!POSIX)('POSIX: counts a hard-linked file once and never follows symlinks (cloud mode is Linux-only, spec §13)', async () => {
    const root = path.join(dir, 'tree');
    await fsp.mkdir(path.join(root, 'a'), { recursive: true });
    await fsp.writeFile(path.join(root, 'a', 'big'), Buffer.alloc(256 * 1024, 1));
    const once = (await walkUsage(root)).bytes;
    await fsp.link(path.join(root, 'a', 'big'), path.join(root, 'hard'));
    expect((await walkUsage(root)).bytes).toBe(once);
    await fsp.mkdir(path.join(dir, 'outside'));
    await fsp.writeFile(path.join(dir, 'outside', 'huge'), Buffer.alloc(1024 * 1024, 1));
    await fsp.symlink(path.join(dir, 'outside'), path.join(root, 'link'));
    const withLink = await walkUsage(root);
    expect(withLink.bytes).toBeLessThan(once + 64 * 1024); // the link's own (tiny) entry only
  });
  it('the shared `seen` set counts a file once across several walks', async () => {
    const root = path.join(dir, 'tree');
    await fsp.mkdir(path.join(root, 'x', 'y'), { recursive: true });
    await fsp.writeFile(path.join(root, 'x', 'y', 'f'), Buffer.alloc(64 * 1024, 1));
    const seen = new Set<string>();
    const inner = await walkUsage(path.join(root, 'x', 'y'), seen);
    const outer = await walkUsage(root, seen);
    const all = await walkUsage(root);
    expect(inner.bytes + outer.bytes).toBe(all.bytes);
  });
  it('a missing folder is 0, a file root counts itself', async () => {
    expect(await walkUsage(path.join(dir, 'missing'))).toEqual({ bytes: 0, inodes: 0 });
    await fsp.writeFile(path.join(dir, 'f'), Buffer.alloc(10000, 1));
    expect((await walkUsage(path.join(dir, 'f'))).inodes).toBe(1);
  });
  it('a deep tree does not overflow the stack', async () => {
    let p = path.join(dir, 'deep');
    for (let i = 0; i < 300; i++) p = path.join(p, 'd');
    await fsp.mkdir(p, { recursive: true });
    expect((await walkUsage(path.join(dir, 'deep'))).inodes).toBe(301);
  });
});

describe('CachedMeasure (at most every 10 min)', () => {
  it('measures once per interval, shares a measurement in flight, re-measures when stale', async () => {
    let now = 1_000_000;
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const m = new CachedMeasure(
      { now: () => now },
      600_000,
      async () => {
        calls++;
        if (calls === 1) await gate;
        return calls;
      },
    );
    const a = m.get();
    const b = m.get();
    release();
    expect(await a).toBe(1);
    expect(await b).toBe(1);
    now += 599_999;
    expect(await m.get()).toBe(1);
    now += 2;
    expect(await m.get()).toBe(2);
    expect(calls).toBe(2);
  });
  it('a failed measurement is not cached', async () => {
    let calls = 0;
    const m = new CachedMeasure({ now: () => 0 }, 1000, async () => {
      calls++;
      if (calls === 1) throw new Error('boom');
      return 'ok';
    });
    await expect(m.get()).rejects.toThrow('boom');
    expect(await m.get()).toBe('ok');
  });
});
