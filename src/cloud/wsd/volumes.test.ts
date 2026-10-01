import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { recordingRunner } from './runner';
import { fakeHost } from './testHost';
import {
  allocationProblem,
  createVolumeManager,
  e2fsckOutcome,
  GIB,
  MIB,
  parseAssociated,
  parseDumpe2fs,
  parseLoopDevice,
  planAttach,
  planCheck,
  planCreate,
  planMount,
  planShrink,
  shrinkProblem,
  sizeArg,
  usageFromStatfs,
  volumePaths,
  workspaceUid,
  type StoreConfig,
} from './volumes';

const POSIX = process.platform !== 'win32';
const d = POSIX ? describe : describe.skip;

describe('volume plans (spec §13.5)', () => {
  it('derives every path from the sequence number only', () => {
    const p = volumePaths({ images: '/var/lib/halugraph-store/images', mounts: '/srv/halugraph/mnt' }, 7);
    expect(p).toEqual({ image: path.join('/var/lib/halugraph-store/images', '7.img'), mount: path.join('/srv/halugraph/mnt', '7'), retiredDir: path.join('/var/lib/halugraph-store/images', 'retired') });
    for (const bad of [0, -1, 1.5, NaN, 1e12, '7' as unknown as number, '../x' as unknown as number]) {
      expect(() => volumePaths({ images: '/i', mounts: '/m' }, bad)).toThrow(/workspace number/);
    }
    expect(workspaceUid(2000000, 7)).toBe(2000007);
  });

  it('creates with fallocate (preallocated) or truncate (sparse), then mkfs.ext4 with the exact options', () => {
    expect(planCreate({ image: '/i/7.img', seq: 7, uid: 2000007, bytes: 50 * GIB, preallocate: true })).toEqual([
      { file: 'fallocate', args: ['-l', '50G', '/i/7.img'] },
      {
        file: 'mkfs.ext4',
        args: ['-q', '-F', '-m', '0', '-i', '8192', '-L', 'hlg7', '-E', 'nodiscard,root_owner=2000007:2000007,lazy_itable_init=0,lazy_journal_init=0', '/i/7.img'],
      },
    ]);
    expect(planCreate({ image: '/i/7.img', seq: 7, uid: 2000007, bytes: 64 * MIB, preallocate: false })[0]).toEqual({ file: 'truncate', args: ['-s', '64M', '/i/7.img'] });
  });

  it('checks with e2fsck -p at start; ≥ 4 is a failure', () => {
    expect(planCheck('/i/7.img', 'start')).toEqual({ file: 'e2fsck', args: ['-p', '/i/7.img'] });
    expect(planCheck('/i/7.img', 'check')).toEqual({ file: 'e2fsck', args: ['-f', '-n', '/i/7.img'] });
    expect(planCheck('/i/7.img', 'repair')).toEqual({ file: 'e2fsck', args: ['-f', '-y', '/i/7.img'] });
    expect([0, 1, 2, 3, 4, 8, 12, 127, 124].map(e2fsckOutcome)).toEqual(['clean', 'repaired', 'repaired', 'repaired', 'failed', 'failed', 'failed', 'failed', 'failed']);
  });

  it('attaches with losetup --find --show --nooverlap and mounts nodev,nosuid,noatime,errors=remount-ro', () => {
    expect(planAttach('/i/7.img', true).args).toEqual(['--find', '--show', '--nooverlap', '--direct-io=on', '/i/7.img']);
    expect(planAttach('/i/7.img', false).args).toEqual(['--find', '--show', '--nooverlap', '/i/7.img']);
    expect(planMount('/dev/loop3', '/m/7')).toEqual({ file: 'mount', args: ['-t', 'ext4', '-o', 'nodev,nosuid,noatime,errors=remount-ro', '/dev/loop3', '/m/7'] });
  });

  it('never mounts with discard or exec', () => {
    const opts = planMount('/dev/loop3', '/m/7').args[3];
    expect(opts).not.toMatch(/discard/);
    expect(opts.split(',')).toEqual(['nodev', 'nosuid', 'noatime', 'errors=remount-ro']);
  });

  it('shrinks with a forced check, resize2fs, then truncate', () => {
    expect(planShrink('/i/7.img', 20 * GIB)).toEqual([
      { file: 'e2fsck', args: ['-f', '-p', '/i/7.img'] },
      { file: 'resize2fs', args: ['/i/7.img', '20G'] },
      { file: 'truncate', args: ['-s', '20G', '/i/7.img'] },
    ]);
  });

  it('formats sizes exactly', () => {
    expect(sizeArg(50 * GIB)).toBe('50G');
    expect(sizeArg(1536 * MIB)).toBe('1536M');
    expect(sizeArg(4097)).toBe('4097');
    for (const bad of [0, -1, 1.5, NaN, Infinity]) expect(() => sizeArg(bad)).toThrow();
  });

  it('parses losetup output strictly', () => {
    expect(parseLoopDevice('/dev/loop12\n')).toBe('/dev/loop12');
    for (const bad of ['', '/dev/sda', '/dev/loop1 /dev/loop2', '/dev/loop1;rm', 'loop1', '/dev/loop-1']) expect(parseLoopDevice(bad)).toBeNull();
    expect(parseAssociated('/dev/loop3\n/dev/loop9\n  \n/dev/sda\nwarning: x\n')).toEqual(['/dev/loop3', '/dev/loop9']);
  });

  it('parses dumpe2fs -h and refuses inconsistent superblocks', () => {
    const out = 'Filesystem volume name:   hlg7\nInode count:              6553600\nBlock count:              13107200\nFree blocks:              12000000\nFree inodes:              6500000\nBlock size:               4096\n';
    expect(parseDumpe2fs(out)).toEqual({ blockCount: 13107200, freeBlocks: 12000000, blockSize: 4096, inodeCount: 6553600, freeInodes: 6500000 });
    expect(parseDumpe2fs(out.replace('Block size:               4096', 'Block size: x'))).toBeNull();
    expect(parseDumpe2fs(out.replace('Free blocks:              12000000', 'Free blocks:              99999999'))).toBeNull();
    expect(parseDumpe2fs('')).toBeNull();
  });

  it('keeps the allocation within the budget (preallocated) or budget × overcommit (sparse)', () => {
    const base = { budgetGb: 600, overcommit: 2, hostMinFreeGb: 100, hostFreeBytes: 1000 * GIB };
    expect(allocationProblem({ ...base, preallocate: true, allocatedBytes: 550 * GIB, addBytes: 50 * GIB })).toBeNull();
    expect(allocationProblem({ ...base, preallocate: true, allocatedBytes: 551 * GIB, addBytes: 50 * GIB })).toMatch(/budget/);
    expect(allocationProblem({ ...base, preallocate: true, allocatedBytes: 0, addBytes: 50 * GIB, hostFreeBytes: 49 * GIB })).toMatch(/free/);
    expect(allocationProblem({ ...base, preallocate: false, allocatedBytes: 1150 * GIB, addBytes: 50 * GIB })).toBeNull();
    expect(allocationProblem({ ...base, preallocate: false, allocatedBytes: 1151 * GIB, addBytes: 50 * GIB })).toMatch(/budget/);
    expect(allocationProblem({ ...base, preallocate: false, allocatedBytes: 0, addBytes: 50 * GIB, hostFreeBytes: 99 * GIB })).toMatch(/minimum/);
  });

  it('shrinks only with 10 % to spare for data and inodes', () => {
    const sb = { blockCount: 13107200, freeBlocks: 13107200 - 2621440, blockSize: 4096, inodeCount: 6553600, freeInodes: 6553600 - 1000 }; // 50 GiB, 10 GiB used
    expect(shrinkProblem(sb, 11 * GIB)).toBeNull();
    expect(shrinkProblem(sb, 10.5 * GIB)).toMatch(/10 %/);
    expect(shrinkProblem(sb, 60 * GIB)).toMatch(/smaller/);
    expect(shrinkProblem({ ...sb, freeInodes: 6553600 - 1_400_000 }, 11 * GIB)).toMatch(/inodes/);
  });

  it('computes usage from statfs', () => {
    expect(usageFromStatfs({ bsize: 4096, blocks: 1000, bfree: 250, files: 100, ffree: 40 })).toEqual({ bytesUsed: 750 * 4096, bytesTotal: 1000 * 4096, inodesUsed: 60, inodesTotal: 100 });
  });
});

d('volume manager (cloud mode is Linux-only (spec §13); the owner and O_NOFOLLOW checks use POSIX modes)', () => {
  let dir: string;
  let store: StoreConfig;
  const uid = process.getuid?.() ?? 0;
  const clock = { now: () => Date.UTC(2026, 9, 1, 12, 30, 0) };
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg vol ü-'));
    store = { images: path.join(dir, 'images'), mounts: path.join(dir, 'mnt'), preallocate: true, budgetGb: 600, overcommit: 2, hostMinFreeGb: 100 };
    sleeps.length = 0;
  });
  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('first start: creates the 0600 image, checks, attaches and mounts it', async () => {
    const h = fakeHost();
    const vm = createVolumeManager({ store, uidBase: 2000000, runner: h.runner, probe: h.probe, expectedOwner: uid, clock, sleep });
    const r = await vm.start(7, 64 * MIB);
    const image = path.join(store.images, '7.img');
    const mount = path.join(store.mounts, '7');
    expect(r).toEqual({ dev: '/dev/loop3', mount, created: true, grown: false, check: 'clean' });
    expect(h.runner.lines()).toEqual([
      `losetup --list --noheadings --output NAME --associated ${image}`,
      `fallocate -l 64M ${image}`,
      `mkfs.ext4 -q -F -m 0 -i 8192 -L hlg7 -E nodiscard,root_owner=2000007:2000007,lazy_itable_init=0,lazy_journal_init=0 ${image}`,
      `e2fsck -p ${image}`,
      `losetup --find --show --nooverlap --direct-io=on ${image}`,
      `mount -t ext4 -o nodev,nosuid,noatime,errors=remount-ro /dev/loop3 ${mount}`,
    ]);
    const st = await fsp.stat(image);
    expect(st.mode & 0o777).toBe(0o600);
    expect(st.size).toBe(64 * MIB);
    expect((await fsp.stat(store.images)).mode & 0o777).toBe(0o700);
    expect((await fsp.stat(store.mounts)).mode & 0o777).toBe(0o711);
    expect(await vm.usage(7)).toEqual({ bytesUsed: 900 * 4096, bytesTotal: 1000 * 4096, inodesUsed: 40, inodesTotal: 50 });
  });

  it('a sparse store creates with truncate', async () => {
    const h = fakeHost();
    const vm = createVolumeManager({ store: { ...store, preallocate: false }, uidBase: 2000000, runner: h.runner, probe: h.probe, expectedOwner: uid, clock, sleep });
    await vm.start(7, 64 * MIB);
    expect(h.runner.lines()[1]).toBe(`truncate -s 64M ${path.join(store.images, '7.img')}`);
  });

  it('e2fsck ≥ 4 → cloud-volume-check-failed and nothing is attached or mounted', async () => {
    const h = fakeHost({ fsck: 4 });
    const vm = createVolumeManager({ store, uidBase: 2000000, runner: h.runner, probe: h.probe, expectedOwner: uid, clock, sleep });
    await expect(vm.start(7, 64 * MIB)).rejects.toMatchObject({ code: 'cloud-volume-check-failed' });
    expect(h.runner.lines().some((l) => l.startsWith('losetup --find') || l.startsWith('mount'))).toBe(false);
  });

  it('a repaired filesystem (exit 1) still starts', async () => {
    const h = fakeHost({ fsck: 1 });
    const vm = createVolumeManager({ store, uidBase: 2000000, runner: h.runner, probe: h.probe, expectedOwner: uid, clock, sleep });
    expect((await vm.start(7, 64 * MIB)).check).toBe('repaired');
  });

  it('a budget that would be exceeded → cloud-store-full, no image left behind', async () => {
    const h = fakeHost();
    const vm = createVolumeManager({ store: { ...store, budgetGb: 1 }, uidBase: 2000000, runner: h.runner, probe: h.probe, expectedOwner: uid, clock, sleep });
    await vm.start(1, 768 * MIB);
    await vm.stop(1);
    await expect(vm.start(2, 512 * MIB)).rejects.toMatchObject({ code: 'cloud-store-full' });
    expect(fs.existsSync(path.join(store.images, '2.img'))).toBe(false);
    expect(await vm.allocatedBytes()).toBe(768 * MIB);
  });

  it('a failing mkfs removes the partial image', async () => {
    const base = fakeHost();
    const runner = recordingRunner(async (file, args) => (file === 'mkfs.ext4' ? { code: 1, stdout: '', stderr: 'boom' } : base.runner.run(file, args)));
    const vm = createVolumeManager({ store, uidBase: 2000000, runner, probe: base.probe, expectedOwner: uid, clock, sleep });
    await expect(vm.start(7, 64 * MIB)).rejects.toThrow(/mkfs.ext4.*boom/);
    expect(fs.existsSync(path.join(store.images, '7.img'))).toBe(false);
  });

  it('refuses an image that is a symlink, not a regular file, or readable by others', async () => {
    const h = fakeHost();
    const vm = createVolumeManager({ store, uidBase: 2000000, runner: h.runner, probe: h.probe, expectedOwner: uid, clock, sleep });
    await fsp.mkdir(store.images, { recursive: true });
    const victim = path.join(dir, 'victim');
    await fsp.writeFile(victim, 'x', { mode: 0o600 });
    await fsp.symlink(victim, path.join(store.images, '7.img'));
    await expect(vm.start(7, 64 * MIB)).rejects.toMatchObject({ code: 'volume-invalid', message: expect.stringMatching(/symbolic link/) });
    await fsp.mkdir(path.join(store.images, '8.img'));
    await expect(vm.start(8, 64 * MIB)).rejects.toMatchObject({ code: 'volume-invalid' });
    await fsp.writeFile(path.join(store.images, '9.img'), '', { mode: 0o644 });
    await fsp.chmod(path.join(store.images, '9.img'), 0o644);
    await expect(vm.start(9, 64 * MIB)).rejects.toMatchObject({ code: 'volume-invalid', message: expect.stringMatching(/mode 644/) });
    const vmOther = createVolumeManager({ store, uidBase: 2000000, runner: h.runner, probe: h.probe, expectedOwner: uid + 1, clock, sleep });
    await fsp.writeFile(path.join(store.images, '10.img'), '', { mode: 0o600 });
    await expect(vmOther.start(10, 64 * MIB)).rejects.toMatchObject({ code: 'volume-invalid', message: expect.stringMatching(/owned by/) });
    // nothing was run against any of them
    expect(h.runner.lines().filter((l) => !l.startsWith('losetup --list'))).toEqual([]);
    expect(await fsp.readFile(victim, 'utf8')).toBe('x');
  });

  it('a higher quota grows the file before the check and the filesystem online after the mount', async () => {
    const h = fakeHost();
    const vm = createVolumeManager({ store, uidBase: 2000000, runner: h.runner, probe: h.probe, expectedOwner: uid, clock, sleep });
    await vm.start(7, 64 * MIB);
    await vm.stop(7);
    h.runner.calls.length = 0;
    const r = await vm.start(7, 128 * MIB);
    expect(r.grown).toBe(true);
    const image = path.join(store.images, '7.img');
    expect(h.runner.lines()).toEqual([
      `losetup --list --noheadings --output NAME --associated ${image}`,
      `fallocate -l 128M ${image}`,
      `e2fsck -p ${image}`,
      `losetup --find --show --nooverlap --direct-io=on ${image}`,
      `mount -t ext4 -o nodev,nosuid,noatime,errors=remount-ro /dev/loop4 ${path.join(store.mounts, '7')}`,
      'losetup -c /dev/loop4',
      'resize2fs /dev/loop4',
    ]);
  });

  it('a mount left behind is unmounted before the check (never fsck a mounted filesystem)', async () => {
    const h = fakeHost();
    const vm = createVolumeManager({ store, uidBase: 2000000, runner: h.runner, probe: h.probe, expectedOwner: uid, clock, sleep });
    await vm.start(7, 64 * MIB);
    h.runner.calls.length = 0;
    await vm.start(7, 64 * MIB);
    const lines = h.runner.lines();
    expect(lines.indexOf(`umount ${path.join(store.mounts, '7')}`)).toBeLessThan(lines.indexOf(`e2fsck -p ${path.join(store.images, '7.img')}`));
    expect(lines).toContain('losetup -d /dev/loop3');
  });

  it('stop: umount up to 3 times 1 s apart, then losetup -d', async () => {
    const h = fakeHost({ umountBusy: 2 });
    const vm = createVolumeManager({ store, uidBase: 2000000, runner: h.runner, probe: h.probe, expectedOwner: uid, clock, sleep });
    await vm.start(7, 64 * MIB);
    h.runner.calls.length = 0;
    await vm.stop(7);
    const mount = path.join(store.mounts, '7');
    expect(h.runner.lines()).toEqual([`umount ${mount}`, `umount ${mount}`, `umount ${mount}`, `losetup --list --noheadings --output NAME --associated ${path.join(store.images, '7.img')}`, 'losetup -d /dev/loop3']);
    expect(sleeps).toEqual([1000, 1000]);
    expect(await vm.usage(7)).toBeNull();
  });

  it('stop: a mount still busy after 3 tries is an error and the device stays attached', async () => {
    const h = fakeHost({ umountBusy: 3 });
    const vm = createVolumeManager({ store, uidBase: 2000000, runner: h.runner, probe: h.probe, expectedOwner: uid, clock, sleep });
    await vm.start(7, 64 * MIB);
    await expect(vm.stop(7)).rejects.toMatchObject({ code: 'volume-busy' });
    expect(h.loops.size).toBe(1);
  });

  it('falls back to losetup without direct I/O when the kernel refuses it', async () => {
    const h = fakeHost({ directIoFails: true });
    const vm = createVolumeManager({ store, uidBase: 2000000, runner: h.runner, probe: h.probe, expectedOwner: uid, clock, sleep });
    expect((await vm.start(7, 64 * MIB)).dev).toBe('/dev/loop3');
    expect(h.runner.lines().filter((l) => l.startsWith('losetup --find'))).toEqual([
      `losetup --find --show --nooverlap --direct-io=on ${path.join(store.images, '7.img')}`,
      `losetup --find --show --nooverlap ${path.join(store.images, '7.img')}`,
    ]);
  });

  it('grows online when mounted; refuses to shrink through grow; checks the budget', async () => {
    const h = fakeHost();
    const vm = createVolumeManager({ store: { ...store, budgetGb: 1 }, uidBase: 2000000, runner: h.runner, probe: h.probe, expectedOwner: uid, clock, sleep });
    await expect(vm.grow(7, 128 * MIB)).rejects.toMatchObject({ code: 'volume-invalid' });
    await vm.start(7, 64 * MIB);
    h.runner.calls.length = 0;
    await vm.grow(7, 128 * MIB);
    expect(h.runner.lines()).toEqual([
      `fallocate -l 128M ${path.join(store.images, '7.img')}`,
      `losetup --list --noheadings --output NAME --associated ${path.join(store.images, '7.img')}`,
      'losetup -c /dev/loop3',
      'resize2fs /dev/loop3',
    ]);
    await expect(vm.grow(7, 64 * MIB)).rejects.toMatchObject({ code: 'volume-invalid' });
    await expect(vm.grow(7, 2 * GIB)).rejects.toMatchObject({ code: 'cloud-store-full' });
  });

  it('offline check and shrink refuse a volume in use', async () => {
    const h = fakeHost();
    const vm = createVolumeManager({ store, uidBase: 2000000, runner: h.runner, probe: h.probe, expectedOwner: uid, clock, sleep });
    await vm.start(7, 64 * MIB);
    await expect(vm.checkOffline(7, false)).rejects.toMatchObject({ code: 'volume-busy' });
    await expect(vm.shrink(7, 32 * MIB)).rejects.toMatchObject({ code: 'volume-busy' });
    await expect(vm.retire(7)).rejects.toMatchObject({ code: 'volume-busy' });
    await vm.stop(7);
    h.runner.calls.length = 0;
    expect((await vm.checkOffline(7, true)).outcome).toBe('clean');
    expect(h.runner.lines()).toContain(`e2fsck -f -y ${path.join(store.images, '7.img')}`);
  });

  it('shrink: reads the superblock and refuses without 10 % to spare', async () => {
    const dump = (free: number) => `Inode count: 8192\nBlock count: 16384\nFree blocks: ${free}\nFree inodes: 8000\nBlock size: 4096\n`; // 64 MiB
    for (const [free, ok] of [
      [16384 - 2048, true], // 8 MiB used → 32 MiB fits
      [16384 - 7800, false], // ~30.5 MiB used → 32 MiB is too tight
    ] as const) {
      const base = fakeHost();
      const runner = recordingRunner(async (file, args) => (file === 'dumpe2fs' ? { code: 0, stdout: dump(free), stderr: '' } : base.runner.run(file, args)));
      const vm = createVolumeManager({ store, uidBase: 2000000, runner, probe: base.probe, expectedOwner: uid, clock, sleep });
      const image = path.join(store.images, '7.img');
      await fsp.rm(image, { force: true });
      await vm.start(7, 64 * MIB);
      await vm.stop(7);
      runner.calls.length = 0;
      if (ok) {
        await vm.shrink(7, 32 * MIB);
        expect(runner.lines()).toEqual([
          `losetup --list --noheadings --output NAME --associated ${image}`,
          `e2fsck -f -p ${image}`,
          `dumpe2fs -h ${image}`,
          `resize2fs ${image} 32M`,
          `truncate -s 32M ${image}`,
        ]);
      } else {
        await expect(vm.shrink(7, 32 * MIB)).rejects.toMatchObject({ code: 'volume-invalid', message: expect.stringMatching(/10 %/) });
        expect(runner.lines().some((l) => l.startsWith('resize2fs'))).toBe(false);
      }
    }
  });

  it('retire moves the image into retired/ without replacing an earlier one', async () => {
    const h = fakeHost();
    const vm = createVolumeManager({ store, uidBase: 2000000, runner: h.runner, probe: h.probe, expectedOwner: uid, clock, sleep });
    await vm.start(7, 64 * MIB);
    await vm.stop(7);
    const first = await vm.retire(7);
    expect(path.basename(first)).toBe('7-20261001T123000Z.img');
    await vm.start(7, 64 * MIB);
    await vm.stop(7);
    expect(path.basename(await vm.retire(7))).toBe('7-20261001T123000Z-2.img');
    expect(fs.existsSync(first)).toBe(true);
    expect(await vm.allocatedBytes()).toBe(0);
  });

  it('serializes work per user and runs different users in parallel', async () => {
    const h = fakeHost();
    const vm = createVolumeManager({ store, uidBase: 2000000, runner: h.runner, probe: h.probe, expectedOwner: uid, clock, sleep });
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const a = vm.locked(7, async () => {
      order.push('a1');
      await gate;
      order.push('a2');
    });
    const b = vm.locked(7, async () => {
      order.push('b');
    });
    const c = vm.locked(8, async () => {
      order.push('c');
    });
    await c;
    expect(order).toEqual(['a1', 'c']);
    release();
    await Promise.all([a, b]);
    expect(order).toEqual(['a1', 'c', 'a2', 'b']);
    // an error releases the lock
    await expect(vm.locked(7, async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    expect(await vm.locked(7, async () => 1)).toBe(1);
  });
});
