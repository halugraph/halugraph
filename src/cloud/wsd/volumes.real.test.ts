/**
 * Opt-in: real loop-mounted ext4 images (spec §13.11, HALUGRAPH_TEST_LOOP=1, as root; ornio only, with the owner's
 * approval). 64 MiB images in a temporary store; workspace numbers from 900000. Every image is unmounted, detached
 * and removed afterwards.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execRunner } from './runner';
import { realSkipReason, testSeq } from './testReal';
import { createVolumeManager, MIB, type VolumeManager } from './volumes';

const reason = realSkipReason('HALUGRAPH_TEST_LOOP');

describe.skipIf(reason !== null)(`volumes on real loop devices${reason ? ` — skipped: ${reason}` : ''}`, () => {
  let dir: string;
  let vm: VolumeManager;
  const seqs: number[] = [];
  beforeAll(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-real-loop-'));
    vm = createVolumeManager({
      store: { images: path.join(dir, 'images'), mounts: path.join(dir, 'mnt'), preallocate: true, budgetGb: 1, overcommit: 1, hostMinFreeGb: 0 },
      uidBase: 2_000_000,
      runner: execRunner(),
      clock: { now: () => Date.now() },
    });
  });
  afterAll(async () => {
    for (const s of seqs) await vm.stop(s).catch(() => undefined);
    await fsp.rm(dir, { recursive: true, force: true });
  });
  const hostFree = () => {
    const s = fs.statfsSync(dir);
    return s.bavail * s.bsize;
  };

  it('a full image fails writes with ENOSPC while the host keeps its free space', async () => {
    const seq = testSeq(0);
    seqs.push(seq);
    const v = await vm.start(seq, 64 * MIB);
    expect(v.created).toBe(true);
    const before = hostFree();
    let err: NodeJS.ErrnoException | null = null;
    const block = Buffer.alloc(MIB, 1);
    try {
      for (let i = 0; i < 200; i++) fs.appendFileSync(path.join(v.mount, 'fill'), block);
    } catch (e) {
      err = e as NodeJS.ErrnoException;
    }
    expect(err?.code).toBe('ENOSPC');
    expect(Math.abs(hostFree() - before)).toBeLessThan(4 * MIB);
    const usage = (await vm.usage(seq))!;
    expect(usage.bytesUsed / usage.bytesTotal).toBeGreaterThan(0.95);
    // the image is owned by the workspace uid inside (root_owner)
    expect(fs.statSync(v.mount).uid).toBe(2_000_000 + seq);
  });

  it('inode exhaustion is contained in the image', async () => {
    const seq = testSeq(1);
    seqs.push(seq);
    const v = await vm.start(seq, 64 * MIB);
    let err: NodeJS.ErrnoException | null = null;
    try {
      for (let i = 0; i < 100_000; i++) fs.writeFileSync(path.join(v.mount, `f${i}`), '');
    } catch (e) {
      err = e as NodeJS.ErrnoException;
    }
    expect(err?.code).toBe('ENOSPC');
    const u = (await vm.usage(seq))!;
    expect(u.inodesUsed / u.inodesTotal).toBeGreaterThan(0.95);
    // the host can still create files
    fs.writeFileSync(path.join(dir, 'host-still-ok'), 'x');
  });

  it('grows online', async () => {
    const seq = seqs[0];
    const before = (await vm.usage(seq))!.bytesTotal;
    await vm.locked(seq, () => vm.grow(seq, 128 * MIB));
    expect((await vm.usage(seq))!.bytesTotal).toBeGreaterThan(before * 1.8);
  });

  it('an unclean filesystem is repaired by e2fsck -p at the next start', async () => {
    const seq = seqs[1];
    await vm.stop(seq);
    execFileSync('debugfs', ['-w', '-R', 'ssv state 0', vm.paths(seq).image], { stdio: 'ignore' });
    const v = await vm.start(seq, 64 * MIB);
    expect(['clean', 'repaired']).toContain(v.check);
    expect(await vm.isMounted(seq)).toBe(true);
  });

  it('stops cleanly: no mount, no loop device left', async () => {
    for (const s of seqs) await vm.stop(s);
    for (const s of seqs) {
      expect(await vm.isMounted(s)).toBe(false);
      expect(await vm.attached(s)).toEqual([]);
    }
  });
});
