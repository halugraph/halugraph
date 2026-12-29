/**
 * One ext4 image per user (spec §13.5): `<store.images>/<n>.img` (root 0600), mounted by `wsd` at
 * `<store.mounts>/<n>` (parent root 0700: no host account traverses into a home) and bind-mounted at `/home/artist`.
 *
 * Pure plans (exact argv lists) + an executor over an injected `CommandRunner` (execFile, no shell), so tests
 * record every command and nothing privileged runs on a development machine. Paths are derived from `seq` only,
 * never from a caller. Host-side work on user data is block-level (the image file) and `statfs` only: nothing
 * here opens, walks or writes a path inside a mounted volume (spec §13 invariant 1).
 *
 * Refusal codes (spec Appendix A.5): `cloud-store-full`, `cloud-volume-check-failed`.
 */
import { constants as fsc } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Clock, VolumeUsage } from '../contracts';
import { describeFailure, keyedMutex, type CommandResult, type CommandRunner } from './runner';

export const GIB = 1024 ** 3;
export const MIB = 1024 ** 2;
/**
 * Largest sequence number: uid_base … uid_base + 999,999 is the range doctor checks is free (spec §13.4); test runs
 * and doctor's probe use 900000 and up (spec §13.11).
 */
export const MAX_SEQ = 999_999;
/** `mkfs.ext4 -i 8192`: one inode per 8 KiB (every compile copies node_modules, spec §13.5). */
export const INODE_RATIO = 8192;

export type VolumeErrorCode = 'cloud-store-full' | 'cloud-volume-check-failed' | 'volume-busy' | 'volume-invalid' | 'volume-missing' | 'volume-failed';

export class VolumeError extends Error {
  constructor(
    readonly code: VolumeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'VolumeError';
  }
}

export interface Cmd {
  file: string;
  args: string[];
}

export interface StoreConfig {
  images: string;
  mounts: string;
  preallocate: boolean;
  budgetGb: number;
  overcommit: number;
  hostMinFreeGb: number;
}

export function isValidSeq(seq: unknown): seq is number {
  return typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0 && seq <= MAX_SEQ;
}

function needSeq(seq: number): void {
  if (!isValidSeq(seq)) throw new VolumeError('volume-invalid', `not a workspace number: ${String(seq)}`);
}

/** Host uid of workspace `seq` (spec §13.4). */
export function workspaceUid(uidBase: number, seq: number): number {
  needSeq(seq);
  return uidBase + seq;
}

export interface VolumePaths {
  image: string;
  mount: string;
  retiredDir: string;
}

/** Every path of a volume, from `seq` alone. */
export function volumePaths(store: Pick<StoreConfig, 'images' | 'mounts'>, seq: number): VolumePaths {
  needSeq(seq);
  return {
    image: path.join(store.images, `${seq}.img`),
    mount: path.join(store.mounts, String(seq)),
    retiredDir: path.join(store.images, 'retired'),
  };
}

/** A size for fallocate / truncate / resize2fs: `<n>G` (GiB) or `<n>M` (MiB) when exact, else bytes. */
export function sizeArg(bytes: number): string {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new VolumeError('volume-invalid', `not a size: ${bytes}`);
  if (bytes % GIB === 0) return `${bytes / GIB}G`;
  if (bytes % MIB === 0) return `${bytes / MIB}M`;
  return String(bytes);
}

// ---------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------

/** Create: reserve the blocks (or a sparse file), then the filesystem owned by the workspace uid. */
export function planCreate(p: { image: string; seq: number; uid: number; bytes: number; preallocate: boolean }): Cmd[] {
  needSeq(p.seq);
  const size = sizeArg(p.bytes);
  return [
    p.preallocate ? { file: 'fallocate', args: ['-l', size, p.image] } : { file: 'truncate', args: ['-s', size, p.image] },
    {
      file: 'mkfs.ext4',
      args: [
        '-q',
        '-F',
        '-m',
        '0',
        '-i',
        String(INODE_RATIO),
        '-L',
        `hlg${p.seq}`,
        '-E',
        `nodiscard,root_owner=${p.uid}:${p.uid},lazy_itable_init=0,lazy_journal_init=0`,
        p.image,
      ],
    },
  ];
}

/** e2fsck: `-p` at every start; `-f -n` (look only) and `-f -y` (repair) for `volume check`. */
export function planCheck(image: string, mode: 'start' | 'check' | 'repair'): Cmd {
  if (mode === 'start') return { file: 'e2fsck', args: ['-p', image] };
  if (mode === 'check') return { file: 'e2fsck', args: ['-f', '-n', image] };
  return { file: 'e2fsck', args: ['-f', '-y', image] };
}

/** e2fsck exit codes: 0 clean, 1 / 2 repaired, ≥ 4 not fixed (never mounted then). */
export function e2fsckOutcome(code: number): 'clean' | 'repaired' | 'failed' {
  if (code === 0) return 'clean';
  if (code === 1 || code === 2 || code === 3) return 'repaired';
  return 'failed';
}

export function planAttach(image: string, directIo: boolean): Cmd {
  return { file: 'losetup', args: ['--find', '--show', '--nooverlap', ...(directIo ? ['--direct-io=on'] : []), image] };
}

export function planAssociated(image: string): Cmd {
  return { file: 'losetup', args: ['--list', '--noheadings', '--output', 'NAME', '--associated', image] };
}

export function planMount(dev: string, mount: string): Cmd {
  return { file: 'mount', args: ['-t', 'ext4', '-o', 'nodev,nosuid,noatime,errors=remount-ro', dev, mount] };
}

export function planUnmount(mount: string): Cmd {
  return { file: 'umount', args: [mount] };
}

export function planDetach(dev: string): Cmd {
  return { file: 'losetup', args: ['-d', dev] };
}

/** Grow the file (blocks reserved, or sparse); the filesystem follows with `planResizeOnline`. */
export function planGrowFile(image: string, bytes: number, preallocate: boolean): Cmd {
  const size = sizeArg(bytes);
  return preallocate ? { file: 'fallocate', args: ['-l', size, image] } : { file: 'truncate', args: ['-s', size, image] };
}

/** Make the loop device see the new size, then grow ext4 online (spec §13.5 Grow). */
export function planResizeOnline(dev: string): Cmd[] {
  return [
    { file: 'losetup', args: ['-c', dev] },
    { file: 'resize2fs', args: [dev] },
  ];
}

/** Read the superblock (block-level; for `volume shrink`). */
export function planDumpe2fs(image: string): Cmd {
  return { file: 'dumpe2fs', args: ['-h', image] };
}

/** Shrink offline (CLI only, workspace stopped): forced check, shrink the filesystem, then the file. */
export function planShrink(image: string, bytes: number): Cmd[] {
  const size = sizeArg(bytes);
  return [
    { file: 'e2fsck', args: ['-f', '-p', image] },
    { file: 'resize2fs', args: [image, size] },
    { file: 'truncate', args: ['-s', size, image] },
  ];
}

// ---------------------------------------------------------------------------
// Parsers and decisions (pure)
// ---------------------------------------------------------------------------

const LOOP_RE = /^\/dev\/loop[0-9]{1,6}$/;

/** `losetup --find --show` → the device, or null when the output is not one loop device. */
export function parseLoopDevice(stdout: string): string | null {
  const dev = stdout.trim();
  return LOOP_RE.test(dev) ? dev : null;
}

/** `losetup --list --noheadings --output NAME --associated <image>` → the devices (anything else is ignored). */
export function parseAssociated(stdout: string): string[] {
  return stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => LOOP_RE.test(l));
}

export interface SuperblockInfo {
  blockCount: number;
  freeBlocks: number;
  blockSize: number;
  inodeCount: number;
  freeInodes: number;
}

/** `dumpe2fs -h` → the counts, or null when a field is missing or not a number. */
export function parseDumpe2fs(stdout: string): SuperblockInfo | null {
  const field = (name: string): number | null => {
    const m = new RegExp(`^${name}:\\s+([0-9]+)\\s*$`, 'm').exec(stdout);
    if (!m) return null;
    const n = Number(m[1]);
    return Number.isSafeInteger(n) ? n : null;
  };
  const r = {
    blockCount: field('Block count'),
    freeBlocks: field('Free blocks'),
    blockSize: field('Block size'),
    inodeCount: field('Inode count'),
    freeInodes: field('Free inodes'),
  };
  if (Object.values(r).some((v) => v === null)) return null;
  const info = r as SuperblockInfo;
  if (info.blockSize <= 0 || info.freeBlocks > info.blockCount || info.freeInodes > info.inodeCount) return null;
  return info;
}

export interface AllocationInput {
  preallocate: boolean;
  budgetGb: number;
  overcommit: number;
  hostMinFreeGb: number;
  /** Sum of the existing images' sizes (retired ones excluded). */
  allocatedBytes: number;
  /** Bytes this operation adds (a new image, or the growth of one). */
  addBytes: number;
  /** Free bytes on the store's filesystem (statfs bavail × bsize). */
  hostFreeBytes: number;
}

/** Why an image cannot be created or grown (→ `cloud-store-full`), or null (spec §13.5 Allocation). */
export function allocationProblem(a: AllocationInput): string | null {
  const budget = a.budgetGb * GIB * (a.preallocate ? 1 : a.overcommit);
  if (a.allocatedBytes + a.addBytes > budget) {
    return `the store's budget is used up (${fmtGb(a.allocatedBytes)} of ${fmtGb(budget)} allocated, ${fmtGb(a.addBytes)} more requested)`;
  }
  if (a.preallocate) {
    if (a.hostFreeBytes < a.addBytes) return `the host's disk has ${fmtGb(a.hostFreeBytes)} free, ${fmtGb(a.addBytes)} needed`;
  } else if (a.hostFreeBytes < a.hostMinFreeGb * GIB) {
    return `the host's disk has ${fmtGb(a.hostFreeBytes)} free, below the minimum of ${a.hostMinFreeGb} GB`;
  }
  return null;
}

function fmtGb(bytes: number): string {
  return `${(bytes / GIB).toFixed(bytes % GIB === 0 ? 0 : 1)} GB`;
}

/** Why a volume cannot shrink to `newBytes`: the data and the inodes must fit with 10 % to spare. */
export function shrinkProblem(sb: SuperblockInfo, newBytes: number): string | null {
  const used = (sb.blockCount - sb.freeBlocks) * sb.blockSize;
  const total = sb.blockCount * sb.blockSize;
  if (newBytes >= total) return `the volume is already ${fmtGb(total)}; shrink only makes it smaller`;
  if (used * 1.1 > newBytes) return `${fmtGb(used)} are used; ${fmtGb(newBytes)} leaves less than 10 % to spare`;
  const inodesUsed = sb.inodeCount - sb.freeInodes;
  const inodesAfter = Math.floor(sb.inodeCount * (newBytes / total));
  if (inodesUsed * 1.1 > inodesAfter) return `${inodesUsed} files exist; a ${fmtGb(newBytes)} volume would have only ${inodesAfter} inodes`;
  return null;
}

/** statfs of a mounted volume → usage (spec §13.5). */
export function usageFromStatfs(st: { bsize: number; blocks: number; bfree: number; files: number; ffree: number }): VolumeUsage {
  return {
    bytesUsed: Math.max(0, (st.blocks - st.bfree) * st.bsize),
    bytesTotal: st.blocks * st.bsize,
    inodesUsed: Math.max(0, st.files - st.ffree),
    inodesTotal: st.files,
  };
}

// ---------------------------------------------------------------------------
// Executor
// ---------------------------------------------------------------------------

export interface VolumeProbe {
  /** Whether a filesystem is mounted at `dir` (another device than its parent). */
  isMounted(dir: string): Promise<boolean>;
  statfs(dir: string): Promise<{ bsize: number; blocks: number; bfree: number; bavail: number; files: number; ffree: number }>;
}

/** The real probe: a mount point has another st_dev than its parent; `fs.statfs`. */
export const realVolumeProbe: VolumeProbe = {
  async isMounted(dir) {
    const [a, b] = await Promise.all([fsp.lstat(dir).catch(() => null), fsp.lstat(path.dirname(dir)).catch(() => null)]);
    if (!a || !b || !a.isDirectory()) return false;
    return a.dev !== b.dev;
  },
  async statfs(dir) {
    const s = await fsp.statfs(dir);
    return { bsize: s.bsize, blocks: s.blocks, bfree: s.bfree, bavail: s.bavail, files: s.files, ffree: s.ffree };
  },
};

/**
 * How long one maintenance command (`e2fsck -f -n` / `-f -y`, the shrink's `e2fsck -f -p` and `resize2fs`) may run
 * before it gets SIGTERM: a repair of a large damaged image takes hours. The operator may set another bound per call
 * (`halugraph-cloud volume … --timeout <n>h`, 1–`MAX_MAINTENANCE_HOURS`). resize2fs has no clean stop: a shrink cut
 * short by its timeout leaves the filesystem for `volume check --repair`.
 */
export const DEFAULT_MAINTENANCE_HOURS = 24;
/** One week; with the client's wait for a shrink (2 × + 1 h) still below setTimeout's 2^31 − 1 ms. */
export const MAX_MAINTENANCE_HOURS = 168;
const HOUR_MS = 3600_000;

export interface VolumeManagerOptions {
  store: StoreConfig;
  uidBase: number;
  runner: CommandRunner;
  probe?: VolumeProbe;
  /** Owner every image must have (root; tests: their own uid). */
  expectedOwner?: number;
  /** `losetup --direct-io=on` (default true; retried without it when refused). */
  directIo?: boolean;
  sleep?: (ms: number) => Promise<void>;
  /** For the retired file name. */
  clock: Clock;
  /** The default bound of one maintenance command (default `DEFAULT_MAINTENANCE_HOURS`). */
  maintenanceTimeoutMs?: number;
}

/** A maintenance call's own bound (the operator's `--timeout`). */
export interface MaintenanceOptions {
  timeoutMs?: number;
}

export interface StartedVolume {
  dev: string;
  mount: string;
  created: boolean;
  grown: boolean;
  check: 'clean' | 'repaired';
}

export interface VolumeManager {
  paths(seq: number): VolumePaths;
  /**
   * The image and mount folders as they must be (root's own, 0700; an older install's wider mode narrowed, a link
   * refused): at wsd's start, so running workspaces do not wait for the next start under an old 0711 `mnt/`.
   */
  prepare(): Promise<void>;
  /** Size of the image (null when there is none); throws `volume-invalid` when it is not a root-owned regular file. */
  imageSize(seq: number): Promise<number | null>;
  /** Sum of all images' sizes (the allocation, spec §13.5). */
  allocatedBytes(): Promise<number>;
  hostFreeBytes(): Promise<number>;
  /** Create (first start) or grow (higher quota) the image, check, attach and mount it. */
  start(seq: number, quotaBytes: number): Promise<StartedVolume>;
  /** Unmount (3 tries 1 s apart) and detach. */
  stop(seq: number): Promise<void>;
  isMounted(seq: number): Promise<boolean>;
  /** Loop devices attached to the image. */
  attached(seq: number): Promise<string[]>;
  /** statfs of the mount; null when not mounted. */
  usage(seq: number): Promise<VolumeUsage | null>;
  /** Grow to `bytes` (online when mounted). */
  grow(seq: number, bytes: number): Promise<void>;
  /** Offline check: look only, or repair. Workspace stopped. Bounded by the maintenance timeout. */
  checkOffline(seq: number, repair: boolean, o?: MaintenanceOptions): Promise<{ outcome: 'clean' | 'repaired' | 'failed'; output: string }>;
  /** Offline shrink (CLI only). Its check and resize2fs are bounded by the maintenance timeout. */
  shrink(seq: number, bytes: number, o?: MaintenanceOptions): Promise<void>;
  /** Move the image to `retired/<n>-<time>.img` (workspace stopped). */
  retire(seq: number): Promise<string>;
  /** Run `fn` holding the per-user lock (wsd's ensure / stop / grow / job use the same one). */
  locked<T>(seq: number, fn: () => Promise<T>): Promise<T>;
}

export function createVolumeManager(o: VolumeManagerOptions): VolumeManager {
  const { store, runner } = o;
  const probe = o.probe ?? realVolumeProbe;
  const expectedOwner = o.expectedOwner ?? 0;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const lock = keyedMutex<number>();
  let directIo = o.directIo ?? true;
  const maintenanceMs = (mo?: MaintenanceOptions) => mo?.timeoutMs ?? o.maintenanceTimeoutMs ?? DEFAULT_MAINTENANCE_HOURS * HOUR_MS;

  const run = async (c: Cmd, timeoutMs?: number): Promise<CommandResult> => runner.run(c.file, c.args, { timeoutMs });
  const must = async (c: Cmd, timeoutMs?: number): Promise<CommandResult> => {
    const r = await run(c, timeoutMs);
    if (r.code !== 0) throw new VolumeError('volume-failed', describeFailure(c.file, c.args, r));
    return r;
  };

  /** The image as a root-owned regular file, opened without following a symlink; null when absent. */
  async function inspectImage(image: string): Promise<{ size: number } | null> {
    let fh: fsp.FileHandle;
    try {
      fh = await fsp.open(image, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return null;
      if (code === 'ELOOP') throw new VolumeError('volume-invalid', `${image} is a symbolic link`);
      throw e;
    }
    try {
      const st = await fh.stat();
      if (!st.isFile()) throw new VolumeError('volume-invalid', `${image} is not a regular file`);
      if (st.uid !== expectedOwner) throw new VolumeError('volume-invalid', `${image} is owned by uid ${st.uid}, not ${expectedOwner}`);
      if ((st.mode & 0o077) !== 0) throw new VolumeError('volume-invalid', `${image} is accessible to others (mode ${(st.mode & 0o777).toString(8)})`);
      return { size: st.size };
    } finally {
      await fh.close();
    }
  }

  async function allocatedBytes(): Promise<number> {
    let names: string[];
    try {
      names = await fsp.readdir(store.images);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw e;
    }
    let sum = 0;
    for (const name of names) {
      if (!/^[1-9][0-9]{0,5}\.img$/.test(name)) continue;
      const st = await fsp.lstat(path.join(store.images, name)).catch(() => null);
      if (st?.isFile()) sum += st.size;
    }
    return sum;
  }

  async function hostFreeBytes(): Promise<number> {
    const s = await probe.statfs(store.images);
    return s.bavail * s.bsize;
  }

  async function checkAllocation(addBytes: number): Promise<void> {
    const problem = allocationProblem({
      preallocate: store.preallocate,
      budgetGb: store.budgetGb,
      overcommit: store.overcommit,
      hostMinFreeGb: store.hostMinFreeGb,
      allocatedBytes: await allocatedBytes(),
      addBytes,
      hostFreeBytes: await hostFreeBytes(),
    });
    if (problem) throw new VolumeError('cloud-store-full', problem);
  }

  /**
   * The image and mount folders: root's own, 0700 — no host account may traverse into a mounted home (mkfs gives
   * the volume's root 0755; dockerd and runc bind-mount it as root). An older install's wider mode is narrowed; a
   * symbolic link or a folder of another owner is refused, never followed.
   */
  async function ensureDirs(): Promise<void> {
    for (const dir of [store.images, store.mounts]) {
      await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
      const st = await fsp.lstat(dir);
      if (st.isSymbolicLink()) throw new VolumeError('volume-invalid', `${dir} is a symbolic link`);
      if (!st.isDirectory()) throw new VolumeError('volume-invalid', `${dir} is not a directory`);
      if (st.uid !== expectedOwner) throw new VolumeError('volume-invalid', `${dir} is owned by uid ${st.uid}, not ${expectedOwner}`);
      if ((st.mode & 0o777) !== 0o700) {
        // through a descriptor opened without following a link: the folder checked above is the one changed
        const fh = await fsp.open(dir, fsc.O_RDONLY | fsc.O_DIRECTORY | fsc.O_NOFOLLOW);
        try {
          await fh.chmod(0o700);
        } finally {
          await fh.close();
        }
      }
    }
  }

  async function attached(seq: number): Promise<string[]> {
    const { image } = volumePaths(store, seq);
    const r = await run(planAssociated(image));
    return r.code === 0 ? parseAssociated(r.stdout) : [];
  }

  async function create(seq: number, bytes: number): Promise<void> {
    const { image } = volumePaths(store, seq);
    await checkAllocation(bytes);
    // exclusive, no symlink, 0600: the file is ours before any command touches it
    const fh = await fsp.open(image, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o600);
    await fh.close();
    try {
      for (const c of planCreate({ image, seq, uid: workspaceUid(o.uidBase, seq), bytes, preallocate: store.preallocate })) await must(c, 30 * 60_000);
    } catch (e) {
      await fsp.rm(image, { force: true }).catch(() => undefined);
      throw e;
    }
  }

  async function unmountAndDetach(seq: number): Promise<void> {
    const { mount } = volumePaths(store, seq);
    for (let attempt = 0; await probe.isMounted(mount); attempt++) {
      const r = await run(planUnmount(mount));
      if (r.code === 0) continue;
      if (attempt >= 2) throw new VolumeError('volume-busy', describeFailure('umount', [mount], r));
      await sleep(1000);
    }
    for (const dev of await attached(seq)) await must(planDetach(dev));
  }

  async function attach(seq: number): Promise<string> {
    const { image } = volumePaths(store, seq);
    let r = await run(planAttach(image, directIo));
    let dev = r.code === 0 ? parseLoopDevice(r.stdout) : null;
    if (!dev && directIo) {
      // the kernel refused direct I/O: a device may still have been set up
      const existing = await attached(seq);
      if (existing.length > 0) return existing[0];
      directIo = false;
      r = await run(planAttach(image, false));
      dev = r.code === 0 ? parseLoopDevice(r.stdout) : null;
    }
    if (!dev) throw new VolumeError('volume-failed', describeFailure('losetup', planAttach(image, directIo).args, r));
    return dev;
  }

  return {
    paths: (seq) => volumePaths(store, seq),
    prepare: () => ensureDirs(),
    imageSize: async (seq) => (await inspectImage(volumePaths(store, seq).image))?.size ?? null,
    allocatedBytes,
    hostFreeBytes,
    attached,
    locked: (seq, fn) => {
      needSeq(seq);
      return lock(seq, fn);
    },

    async start(seq, quotaBytes) {
      const { image, mount } = volumePaths(store, seq);
      sizeArg(quotaBytes);
      await ensureDirs();
      let info = await inspectImage(image);
      let created = false;
      let grown = false;
      // A mount left behind without a container (wsd or host crash): never fsck a mounted filesystem.
      if ((await probe.isMounted(mount)) || (await attached(seq)).length > 0) await unmountAndDetach(seq);
      if (!info) {
        await create(seq, quotaBytes);
        created = true;
        info = await inspectImage(image);
        if (!info) throw new VolumeError('volume-failed', `${image} vanished after it was created`);
      } else if (info.size < quotaBytes) {
        await checkAllocation(quotaBytes - info.size);
        await must(planGrowFile(image, quotaBytes, store.preallocate), 30 * 60_000);
        grown = true;
      }
      const fsck = await run(planCheck(image, 'start'), 60 * 60_000);
      const outcome = e2fsckOutcome(fsck.code);
      if (outcome === 'failed') {
        throw new VolumeError('cloud-volume-check-failed', `e2fsck -p could not repair ${image} (exit ${fsck.code}); the workspace needs a check by the administrator`);
      }
      const dev = await attach(seq);
      try {
        await fsp.mkdir(mount, { recursive: true, mode: 0o700 });
        await must(planMount(dev, mount));
        if (!(await probe.isMounted(mount))) throw new VolumeError('volume-failed', `${mount} is not a mount point after mount`);
        if (grown) for (const c of planResizeOnline(dev)) await must(c, 30 * 60_000);
      } catch (e) {
        await unmountAndDetach(seq).catch(() => undefined);
        throw e;
      }
      return { dev, mount, created, grown, check: outcome };
    },

    stop: (seq) => unmountAndDetach(seq),

    isMounted: (seq) => probe.isMounted(volumePaths(store, seq).mount),

    async usage(seq) {
      const { mount } = volumePaths(store, seq);
      if (!(await probe.isMounted(mount))) return null;
      return usageFromStatfs(await probe.statfs(mount));
    },

    async grow(seq, bytes) {
      const { image } = volumePaths(store, seq);
      const info = await inspectImage(image);
      if (!info) throw new VolumeError('volume-invalid', `workspace ${seq} has no volume yet; the quota applies when it is created`);
      sizeArg(bytes);
      if (bytes <= info.size) throw new VolumeError('volume-invalid', `the volume is already ${fmtGb(info.size)}; grow only makes it larger`);
      await checkAllocation(bytes - info.size);
      await must(planGrowFile(image, bytes, store.preallocate), 30 * 60_000);
      const devs = await attached(seq);
      if (devs.length > 0 && (await probe.isMounted(volumePaths(store, seq).mount))) {
        for (const c of planResizeOnline(devs[0])) await must(c, 30 * 60_000);
      }
    },

    async checkOffline(seq, repair, mo) {
      const { image } = volumePaths(store, seq);
      if (!(await inspectImage(image))) throw new VolumeError('volume-invalid', `workspace ${seq} has no volume`);
      if ((await attached(seq)).length > 0) throw new VolumeError('volume-busy', `the volume of workspace ${seq} is in use; stop the workspace first`);
      const r = await run(planCheck(image, repair ? 'repair' : 'check'), maintenanceMs(mo));
      // -n: exit 4 means "errors found, left uncorrected"
      return { outcome: e2fsckOutcome(r.code), output: (r.stdout + r.stderr).trim() };
    },

    async shrink(seq, bytes, mo) {
      const { image } = volumePaths(store, seq);
      if (!(await inspectImage(image))) throw new VolumeError('volume-invalid', `workspace ${seq} has no volume`);
      if ((await attached(seq)).length > 0) throw new VolumeError('volume-busy', `the volume of workspace ${seq} is in use; stop the workspace first`);
      sizeArg(bytes);
      const [check, resize, truncate] = planShrink(image, bytes);
      const fsck = await run(check, maintenanceMs(mo));
      if (e2fsckOutcome(fsck.code) === 'failed') throw new VolumeError('cloud-volume-check-failed', describeFailure(check.file, check.args, fsck));
      const dump = await must(planDumpe2fs(image));
      const sb = parseDumpe2fs(dump.stdout);
      if (!sb) throw new VolumeError('volume-failed', `could not read the superblock of ${image}`);
      const problem = shrinkProblem(sb, bytes);
      if (problem) throw new VolumeError('volume-invalid', problem);
      await must(resize, maintenanceMs(mo));
      await must(truncate);
    },

    async retire(seq) {
      const { image, retiredDir } = volumePaths(store, seq);
      if (!(await inspectImage(image))) {
        // a store that is not there (its disk is not mounted) is no proof that the workspace never had a volume
        if (!(await fsp.lstat(store.images).catch(() => null))) throw new VolumeError('volume-failed', `the store ${store.images} is not there`);
        throw new VolumeError('volume-missing', `workspace ${seq} has no volume`);
      }
      if ((await attached(seq)).length > 0 || (await probe.isMounted(volumePaths(store, seq).mount))) {
        throw new VolumeError('volume-busy', `the volume of workspace ${seq} is in use; stop the workspace first`);
      }
      await fsp.mkdir(retiredDir, { recursive: true, mode: 0o700 });
      const stamp = new Date(o.clock.now()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
      for (let i = 1; ; i++) {
        const target = path.join(retiredDir, `${seq}-${stamp}${i === 1 ? '' : `-${i}`}.img`);
        // never replace an earlier retirement (the folder is root's own, so check-then-rename is safe)
        if (await fsp.lstat(target).catch(() => null)) continue;
        await fsp.rename(image, target);
        return target;
      }
    },
  };
}
