import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CloudConfig } from '../contracts';
import { recordingRunner } from './runner';
import { fakeHost } from './testHost';
import { createVolumeManager, MIB, type StoreConfig } from './volumes';
import { runVolumeCli, type VolumeCliIo } from './volumeCli';

const POSIX = process.platform !== 'win32';
const d = POSIX ? describe : describe.skip;

d('halugraph-cloud volume (cloud mode is Linux-only (spec §13))', () => {
  let dir: string;
  let store: StoreConfig;
  let out: string;
  let err: string;
  let host: ReturnType<typeof fakeHost>;
  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg vol cli-'));
    store = { images: path.join(dir, 'images'), mounts: path.join(dir, 'mnt'), preallocate: true, budgetGb: 600, overcommit: 2, hostMinFreeGb: 100 };
    out = '';
    err = '';
    host = fakeHost();
  });
  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  const io = (over: Partial<VolumeCliIo> = {}): VolumeCliIo => ({
    stdout: (s) => (out += s),
    stderr: (s) => (err += s),
    isRoot: () => true,
    loadConfig: async () => ({ backend: 'docker', store, docker: { uidBase: 2000000 } }) as unknown as CloudConfig,
    seqOf: async (_c, login) => (login === 'skmp' ? 7 : null),
    volumes: () => createVolumeManager({ store, uidBase: 2000000, runner: host.runner, probe: host.probe, expectedOwner: process.getuid!(), clock: { now: () => 0 }, sleep: async () => undefined }),
    ...over,
  });
  const vm = () => createVolumeManager({ store, uidBase: 2000000, runner: host.runner, probe: host.probe, expectedOwner: process.getuid!(), clock: { now: () => 0 }, sleep: async () => undefined });

  it('check: e2fsck -f -n of a stopped volume; --repair: -f -y; the login in any case', async () => {
    await vm().start(7, 64 * MIB);
    await vm().stop(7);
    host.runner.calls.length = 0;
    expect(await runVolumeCli(['check', 'SKMP', '--config', '/x/cloud.yaml'], io())).toBe(0);
    expect(out).toMatch(/skmp \(#7\): clean/);
    expect(host.runner.lines()).toContain(`e2fsck -f -n ${path.join(store.images, '7.img')}`);
    expect(await runVolumeCli(['check', 'skmp', '--repair'], io())).toBe(0);
    expect(host.runner.lines()).toContain(`e2fsck -f -y ${path.join(store.images, '7.img')}`);
  });

  it('check: errors found → exit 1 with the next step', async () => {
    host = fakeHost({ fsck: 4 });
    await fsp.mkdir(store.images, { recursive: true });
    await fsp.writeFile(path.join(store.images, '7.img'), '', { mode: 0o600 });
    expect(await runVolumeCli(['check', 'skmp'], io())).toBe(1);
    expect(err).toMatch(/--repair/);
  });

  it('refuses a running workspace, an unknown login, non-root, bad usage', async () => {
    await vm().start(7, 64 * MIB);
    expect(await runVolumeCli(['check', 'skmp'], io())).toBe(1);
    expect(err).toMatch(/stop the workspace first/);
    expect(await runVolumeCli(['check', 'nobody-here'], io())).toBe(1);
    expect(await runVolumeCli(['check', 'skmp'], io({ isRoot: () => false }))).toBe(1);
    for (const bad of [[], ['check'], ['grow', 'skmp'], ['check', 'skmp', 'extra'], ['shrink', 'skmp'], ['shrink', 'skmp', '1.5'], ['shrink', 'skmp', '0'], ['shrink', 'skmp', '10', '--repair'], ['check', '../etc'], ['check', 'skmp', '--force']]) {
      expect(await runVolumeCli(bad, io()), JSON.stringify(bad)).toBe(2);
    }
  });

  it('shrink: offline, with 10 % to spare', async () => {
    const dump = `Inode count: 8192\nBlock count: 16384\nFree blocks: ${16384 - 2048}\nFree inodes: 8000\nBlock size: 4096\n`;
    const base = fakeHost();
    const runner = recordingRunner(async (f, a) => (f === 'dumpe2fs' ? { code: 0, stdout: dump, stderr: '' } : base.runner.run(f, a)));
    const make = () => createVolumeManager({ store, uidBase: 2000000, runner, probe: base.probe, expectedOwner: process.getuid!(), clock: { now: () => 0 }, sleep: async () => undefined });
    await make().start(7, 128 * MIB);
    await make().stop(7);
    // 128 MiB volume with 8 MiB used: 1 GB would not be a shrink; the CLI takes whole GB, so test via the manager size
    expect(await runVolumeCli(['shrink', 'skmp', '1'], io({ volumes: make }))).toBe(1);
    expect(err).toMatch(/smaller/);
  });

  it('only for the docker backend', async () => {
    expect(await runVolumeCli(['check', 'skmp'], io({ loadConfig: async () => ({ backend: 'process' }) as unknown as CloudConfig }))).toBe(1);
    expect(err).toMatch(/docker backend/);
  });
});
