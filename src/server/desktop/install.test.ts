/**
 * Installed copies and the files in `<B>` (spec §14.7, §5.1 the init refusal). Every test builds its own install
 * folders in a temp world.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DESKTOP_TEXT, fillText, type InstallJson } from '../../shared/desktop';
import { removeTree } from '../testSpawn';
import {
  CURRENT_FILE,
  appDir,
  INSTALL_JSON,
  RELEASE_JSON,
  UPDATE_STATE_JSON,
  initRefusal,
  insideInstallFolder,
  installInfo,
  installedCopy,
  isInstallFolder,
  readCurrent,
  readInstallJson,
  readReleaseJson,
  readUpdateState,
  writeCurrent,
  writeInstallJson,
  writeUpdateState,
} from './install';

let world: string;
beforeEach(async () => {
  world = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-install ✨ '));
});
afterEach(async () => {
  await removeTree(world);
});

const R1 = '0.1.0-1a4dd61';
const R2 = '0.1.1-2b5ee72';
const INSTALL: InstallJson = { schema: 1, source: 'https://halugraph.com', autoUpdate: true, installer: 'install.sh', home: '/h', desktopIcon: true };

/** An install folder `<world>/<name>` with `current` = R1 and the payload folder of R1 (plus `extra` releases). */
async function makeInstall(name = 'base', opts: { install?: unknown; current?: string | null; releases?: string[] } = {}): Promise<string> {
  const base = path.join(world, name);
  await fsp.mkdir(base, { recursive: true });
  if (opts.install !== null) await fsp.writeFile(path.join(base, INSTALL_JSON), JSON.stringify(opts.install ?? INSTALL));
  if (opts.current !== null) await fsp.writeFile(path.join(base, CURRENT_FILE), `${opts.current ?? R1}\n`);
  for (const r of opts.releases ?? [R1]) {
    const app = path.join(base, 'versions', r);
    await fsp.mkdir(path.join(app, 'desktop'), { recursive: true });
    await fsp.mkdir(path.join(app, 'bin'), { recursive: true });
    await fsp.writeFile(path.join(app, 'bin', 'halugraph.js'), '');
    await fsp.writeFile(path.join(app, RELEASE_JSON), JSON.stringify({ release: r, seq: 100, channel: 'release' }));
  }
  return base;
}

describe('isInstallFolder / insideInstallFolder', () => {
  it('an install folder holds current and an install.json with "installer"', async () => {
    const base = await makeInstall();
    expect(await isInstallFolder(base)).toBe(true);
  });

  it('look-alikes are not: no current, an install.json without installer, a folder named install.json, broken JSON', async () => {
    expect(await isInstallFolder(await makeInstall('a', { current: null }))).toBe(false);
    expect(await isInstallFolder(await makeInstall('b', { install: { schema: 1, home: '/h' } }))).toBe(false);
    expect(await isInstallFolder(await makeInstall('c', { install: null }))).toBe(false);
    const d = await makeInstall('d', { install: null });
    await fsp.mkdir(path.join(d, INSTALL_JSON));
    expect(await isInstallFolder(d)).toBe(false);
    const e = await makeInstall('e', { install: null });
    await fsp.writeFile(path.join(e, INSTALL_JSON), '{"installer": ');
    expect(await isInstallFolder(e)).toBe(false);
    expect(await isInstallFolder(path.join(world, 'missing'))).toBe(false);
  });

  it('a UTF-8 byte order mark before install.json is tolerated (Notepad; spec §14.7: written without one)', async () => {
    const base = await makeInstall('bom', { install: null });
    await fsp.writeFile(path.join(base, INSTALL_JSON), `\uFEFF${JSON.stringify(INSTALL)}`);
    expect(await isInstallFolder(base)).toBe(true);
    expect(await readInstallJson(base)).toEqual(INSTALL);
    await fsp.writeFile(path.join(base, UPDATE_STATE_JSON), `\uFEFF${JSON.stringify({ lastCheck: 'x', result: 'current', seq: 5, failures: 0 })}`);
    expect(await readUpdateState(base)).toEqual({ lastCheck: 'x', result: 'current', seq: 5, failures: 0 });
    // UTF-16 is not JSON halugraph writes or reads
    await fsp.writeFile(path.join(base, INSTALL_JSON), Buffer.from(`\uFEFF${JSON.stringify(INSTALL)}`, 'utf16le'));
    expect(await isInstallFolder(base)).toBe(false);
  });

  it('a "current" that is a folder is no install folder', async () => {
    const base = await makeInstall('dir', { current: null });
    await fsp.mkdir(path.join(base, CURRENT_FILE));
    expect(await isInstallFolder(base)).toBe(false);
  });

  it('an install.json of a later schema, or with unknown keys, still makes an install folder (conservative)', async () => {
    expect(await isInstallFolder(await makeInstall('f', { install: { schema: 7, installer: 'something-new', more: 1 } }))).toBe(true);
  });

  it('insideInstallFolder walks up: the folder itself, deep inside, a path that does not exist yet', async () => {
    const base = await makeInstall();
    expect(await insideInstallFolder(base)).toBe(base);
    const deep = path.join(base, 'versions', R1, 'x', 'y z', 'ü');
    await fsp.mkdir(deep, { recursive: true });
    expect(await insideInstallFolder(deep)).toBe(base);
    expect(await insideInstallFolder(path.join(base, 'not', 'yet'))).toBe(base);
    expect(await insideInstallFolder(world)).toBeNull();
    expect(await insideInstallFolder(path.join(world, 'elsewhere'))).toBeNull();
  });

  // POSIX only: creating a symlink needs Developer Mode on Windows; the walk itself is the same code (tested above on both)
  it.skipIf(process.platform === 'win32')('insideInstallFolder sees through a symlink into an install folder (POSIX: Windows symlinks need Developer Mode)', async () => {
    const base = await makeInstall();
    const link = path.join(world, 'link');
    await fsp.symlink(path.join(base, 'versions'), link);
    expect(await insideInstallFolder(path.join(link, R1))).toBe(base);
  });
});

describe('installedCopy (spec §14.7: <B>/versions/<R>/ inside an install folder)', () => {
  it('true for <B>/versions/<R>', async () => {
    const base = await makeInstall();
    const app = path.join(base, 'versions', R1);
    expect(await installedCopy(app)).toEqual({ base, release: R1, appDir: app });
    expect(await installedCopy(`${app}${path.sep}`)).toEqual({ base, release: R1, appDir: app });
  });

  it('false for a checkout, a wip build, an npm link, a versions folder outside an install folder, a hidden partial', async () => {
    const base = await makeInstall();
    expect(await installedCopy(path.join(world, 'checkout'))).toBeNull();
    expect(await installedCopy(path.join(world, 'wip', '20261003-120000'))).toBeNull();
    expect(await installedCopy(path.join(world, 'lib', 'node_modules', 'halugraph'))).toBeNull();
    const fake = await makeInstall('fake', { install: null });
    expect(await installedCopy(path.join(fake, 'versions', R1))).toBeNull();
    expect(await installedCopy(path.join(base, 'versions', `.${R2}.partial`))).toBeNull();
    expect(await installedCopy(path.join(base, 'other', R1))).toBeNull();
    expect(await installedCopy(base)).toBeNull();
  });
});

describe('installedCopy: the "versions" name by the platform\'s rules', () => {
  // POSIX paths: the case-insensitive rule is win32's, checked by its counterpart below on Windows
  it.skipIf(process.platform === 'win32')('Linux and macOS: "Versions" is not "versions" (POSIX paths; the win32 rule runs on Windows)', async () => {
    const base = await makeInstall('cased', { releases: [] });
    const app = path.join(base, 'Versions', R1);
    await fsp.mkdir(app, { recursive: true });
    expect(await installedCopy(app, 'linux')).toBeNull();
    expect(await installedCopy(app, 'darwin')).toBeNull();
  });

  // Windows paths: the counterpart of the POSIX test above
  it.runIf(process.platform === 'win32')('Windows: "Versions" is "versions" (Windows paths; the POSIX rule runs elsewhere)', async () => {
    const base = await makeInstall('cased', { releases: [] });
    const app = path.join(base, 'Versions', R1);
    await fsp.mkdir(app, { recursive: true });
    expect(await installedCopy(app, 'win32')).toMatchObject({ release: R1 });
  });
});

describe('appDir (spec §5.2: InstanceInfo.app = the canonical folder the server runs from)', () => {
  it('the folder holding templates/project, found upward (the bundle runs from <app>/dist/server)', async () => {
    const base = await makeInstall();
    const app = path.join(base, 'versions', R1);
    await fsp.mkdir(path.join(app, 'templates', 'project'), { recursive: true });
    await fsp.mkdir(path.join(app, 'dist', 'server'), { recursive: true });
    expect(appDir(path.join(app, 'dist', 'server'))).toBe(fs.realpathSync(app));
    expect(appDir(app)).toBe(fs.realpathSync(app));
  });

  it('by default the folder this module runs from: here the checkout, canonical', () => {
    expect(appDir()).toBe(fs.realpathSync(path.resolve(__dirname, '..', '..', '..')));
  });

  // POSIX only: creating a symlink needs Developer Mode on Windows; canonicalRoot is tested per platform in paths.test.ts
  it.skipIf(process.platform === 'win32')('through a symlink: the canonical path, so --app-under and the clean-up compare equal paths (POSIX: Windows symlinks need Developer Mode)', async () => {
    const base = await makeInstall();
    const app = path.join(base, 'versions', R1);
    await fsp.mkdir(path.join(app, 'templates', 'project'), { recursive: true });
    await fsp.mkdir(path.join(app, 'dist', 'server'), { recursive: true });
    const link = path.join(world, 'linked base');
    await fsp.symlink(base, link);
    const real = fs.realpathSync(app);
    expect(appDir(path.join(link, 'versions', R1, 'dist', 'server'))).toBe(real);
    // installedCopy answers with canonical paths too, whatever spelling it was given
    expect(await installedCopy(path.join(link, 'versions', R1))).toEqual({ base: fs.realpathSync(base), release: R1, appDir: real });
  });

  it('throws when no templates/project is above it (an incomplete installation)', async () => {
    expect(() => appDir(path.join(world, 'nothing', 'here'))).toThrow(/templates/);
  });
});

describe('install.json', () => {
  it('reads the known keys (unknown ones ignored) and null when missing or unusable', async () => {
    const base = await makeInstall('a', { install: { ...INSTALL, future: [1] } });
    expect(await readInstallJson(base)).toEqual(INSTALL);
    expect(await readInstallJson(path.join(world, 'none'))).toBeNull();
    const broken = await makeInstall('b', { install: null });
    await fsp.writeFile(path.join(broken, INSTALL_JSON), '\uFEFF{');
    expect(await readInstallJson(broken)).toBeNull();
  });

  it('a round trip keeps the keys this halugraph does not know (a newer installer wrote them)', async () => {
    const base = await makeInstall('a', { install: { ...INSTALL, future: { x: 1 }, created: ['/x'] } });
    const read = (await readInstallJson(base))!;
    await writeInstallJson(base, { ...read, autoUpdate: false });
    const raw = JSON.parse(await fsp.readFile(path.join(base, INSTALL_JSON), 'utf8'));
    expect(raw).toEqual({ ...INSTALL, autoUpdate: false, future: { x: 1 }, created: ['/x'] });
    expect(await readInstallJson(base)).toEqual({ ...INSTALL, autoUpdate: false, created: ['/x'] });
  });

  it('writes a new file, and an optional key that is gone from the value is removed', async () => {
    const base = path.join(world, 'new');
    await writeInstallJson(base, { ...INSTALL, created: ['/a'] });
    expect(await readInstallJson(base)).toEqual({ ...INSTALL, created: ['/a'] });
    await writeInstallJson(base, INSTALL);
    expect(JSON.parse(await fsp.readFile(path.join(base, INSTALL_JSON), 'utf8'))).toEqual(INSTALL);
  });
});

describe('current', () => {
  it('reads <R> (trailing newline or not), null when missing or not a release name', async () => {
    const base = await makeInstall();
    expect(await readCurrent(base)).toBe(R1);
    await fsp.writeFile(path.join(base, CURRENT_FILE), R2);
    expect(await readCurrent(base)).toBe(R2);
    await fsp.writeFile(path.join(base, CURRENT_FILE), '../../etc\n');
    expect(await readCurrent(base)).toBeNull();
    await fsp.writeFile(path.join(base, CURRENT_FILE), `${R1}\r\n`);
    expect(await readCurrent(base)).toBe(R1);
    expect(await readCurrent(path.join(world, 'none'))).toBeNull();
  });

  it('writeCurrent is atomic: readers see the old or the new name, never a part (no temp file left)', async () => {
    const base = await makeInstall();
    const seen = new Set<string>();
    let done = false;
    const reader = (async () => {
      while (!done) {
        const text = await fsp.readFile(path.join(base, CURRENT_FILE), 'utf8').catch(() => 'missing');
        seen.add(text);
        await new Promise((r) => setImmediate(r));
      }
    })();
    for (let i = 0; i < 40; i++) await writeCurrent(base, i % 2 ? R1 : R2);
    done = true;
    await reader;
    for (const text of seen) expect([`${R1}\n`, `${R2}\n`]).toContain(text);
    expect((await fsp.readdir(base)).sort()).toEqual([CURRENT_FILE, INSTALL_JSON, 'versions'].sort());
    expect(await readCurrent(base)).toBe(R1);
  });

  it('writeCurrent retries a Windows "in use" rename (EPERM) with the transient policy, then succeeds', async () => {
    const base = await makeInstall();
    const delays: number[] = [];
    let calls = 0;
    await writeCurrent(base, R2, {
      platform: 'win32',
      sleep: async (ms) => {
        delays.push(ms);
      },
      fs: {
        rename: async (from, to) => {
          calls++;
          if (calls <= 2) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
          await fsp.rename(from, to);
        },
      },
    });
    expect(delays).toEqual([10, 20]);
    expect(await readCurrent(base)).toBe(R2);
  });

  it('writeCurrent refuses a name that is not a release; "." and ".." never name a version folder', async () => {
    const base = await makeInstall();
    await expect(writeCurrent(base, '../x')).rejects.toThrow(/release/);
    await expect(writeCurrent(base, '..')).rejects.toThrow(/release/);
    await expect(writeCurrent(base, '.')).rejects.toThrow(/release/);
    for (const bad of ['..', '.', '-x']) {
      await fsp.writeFile(path.join(base, CURRENT_FILE), `${bad}\n`);
      expect(await readCurrent(base), bad).toBeNull();
    }
    await fsp.writeFile(path.join(base, CURRENT_FILE), `${R1}\n`);
    expect(await readCurrent(base)).toBe(R1);
  });
});

describe('release.json and update-state.json', () => {
  it('readReleaseJson reads <app>/desktop/release.json', async () => {
    const base = await makeInstall();
    expect(await readReleaseJson(path.join(base, 'versions', R1))).toEqual({ release: R1, seq: 100, channel: 'release' });
    expect(await readReleaseJson(path.join(world, 'none'))).toBeNull();
  });

  it('update-state.json round trip keeps unknown keys', async () => {
    const base = await makeInstall();
    await fsp.writeFile(path.join(base, UPDATE_STATE_JSON), JSON.stringify({ lastCheck: 'x', result: 'current', seq: 5, failures: 0, later: true }));
    const st = (await readUpdateState(base))!;
    expect(st).toEqual({ lastCheck: 'x', result: 'current', seq: 5, failures: 0 });
    await writeUpdateState(base, { ...st, result: 'failed', failures: 1, error: 'offline' });
    expect(JSON.parse(await fsp.readFile(path.join(base, UPDATE_STATE_JSON), 'utf8'))).toEqual({
      lastCheck: 'x',
      result: 'failed',
      seq: 5,
      failures: 1,
      error: 'offline',
      later: true,
    });
    expect(await readUpdateState(path.join(world, 'none'))).toBeNull();
  });
});

describe('installInfo (ProjectInfo.install, spec §14.7 What the editor shows)', () => {
  it('an installed copy: its release, current, autoUpdate and the update state', async () => {
    const base = await makeInstall('base', { current: R2, releases: [R1, R2] });
    await fsp.writeFile(path.join(base, UPDATE_STATE_JSON), JSON.stringify({ lastCheck: '2026-10-03T00:00:00.000Z', result: 'failed', seq: 7, failures: 3, error: 'offline' }));
    expect(await installInfo(path.join(base, 'versions', R1))).toEqual({
      release: R1,
      current: R2,
      autoUpdate: true,
      lastCheck: '2026-10-03T00:00:00.000Z',
      lastResult: 'failed',
      failures: 3,
      lastError: 'offline',
    });
  });

  it('no update state yet: only release, current and autoUpdate; an unreadable install.json reads as updates off', async () => {
    const base = await makeInstall('base', { install: { schema: 9, installer: 'setup.exe' } });
    expect(await installInfo(path.join(base, 'versions', R1))).toEqual({ release: R1, current: R1, autoUpdate: false });
  });

  it('null for a checkout', async () => {
    expect(await installInfo(world)).toBeNull();
  });
});

describe('initRefusal (spec §5.1: no new project inside an install folder or $HALUGRAPH_HOME, nor around them or the home folder)', () => {
  it('inside an install folder (deep, or a folder that does not exist yet) → refusedOther with the path', async () => {
    const base = await makeInstall();
    const target = path.join(base, 'versions', R1, 'my project');
    expect(await initRefusal(target, path.join(world, 'hh'))).toBe(fillText(DESKTOP_TEXT.refusedOther, { path: target }));
    expect(await initRefusal(base, path.join(world, 'hh'))).toBe(fillText(DESKTOP_TEXT.refusedOther, { path: base }));
  });

  it('$HALUGRAPH_HOME itself and inside it → refused; a sibling with the same prefix → null', async () => {
    const hh = path.join(world, 'hh');
    await fsp.mkdir(hh);
    expect(await initRefusal(hh, hh)).toBe(fillText(DESKTOP_TEXT.refusedOther, { path: hh }));
    expect(await initRefusal(path.join(hh, 'desktop', 'x'), hh)).not.toBeNull();
    expect(await initRefusal(path.join(world, 'hh2'), hh)).toBeNull();
    expect(await initRefusal(path.join(world, 'proj ✨'), hh)).toBeNull();
  });

  // POSIX only: symlinks need Developer Mode on Windows; isInside / canonicalRoot are tested per platform in paths.test.ts
  it.skipIf(process.platform === 'win32')('a symlink into $HALUGRAPH_HOME is inside it (POSIX: Windows symlinks need Developer Mode)', async () => {
    const hh = path.join(world, 'hh');
    await fsp.mkdir(hh);
    await fsp.symlink(hh, path.join(world, 'alias'));
    expect(await initRefusal(path.join(world, 'alias', 'p'), hh)).not.toBeNull();
  });

  it('an empty $HALUGRAPH_HOME means the default ~/.halugraph, never the working folder', async () => {
    expect(await initRefusal(path.join(process.cwd(), 'hlg-install-no-such-folder'), '')).toBeNull();
    expect(await initRefusal(path.join(os.homedir(), '.halugraph', 'x'), '')).not.toBeNull();
  });

  it('a folder that holds the home folder, $HALUGRAPH_HOME or the default install folder → refused (C-F11: it would commit all of them)', async () => {
    const home = path.join(world, 'users', 'ada');
    const env = { HOME: home, USERPROFILE: home, XDG_DATA_HOME: path.join(world, 'data', 'share') };
    const refused = (p: string) => fillText(DESKTOP_TEXT.refusedOther, { path: p });
    expect(await initRefusal(path.join(world, 'users'), path.join(world, 'hh'), 'linux', env)).toBe(refused(path.join(world, 'users')));
    expect(await initRefusal(home, path.join(world, 'hh'), 'linux', env)).toBe(refused(home));
    expect(await initRefusal(world, path.join(world, 'hh'), 'linux', env)).toBe(refused(world));
    expect(await initRefusal(path.join(world, 'data'), path.join(world, 'elsewhere', 'hh'), 'linux', env)).toBe(refused(path.join(world, 'data')));
    expect(await initRefusal(path.join(world, 'elsewhere'), path.join(world, 'elsewhere', 'hh'), 'linux', env)).toBe(refused(path.join(world, 'elsewhere')));
    // a folder beside them, or inside the home folder, is fine
    expect(await initRefusal(path.join(world, 'users', 'bob'), path.join(world, 'hh'), 'linux', env)).toBeNull();
    expect(await initRefusal(path.join(home, 'proj'), path.join(world, 'hh'), 'linux', env)).toBeNull();
  });

  it('never writes anything (a snapshot of the world before and after)', async () => {
    const base = await makeInstall();
    const snap = () => fs.readdirSync(world, { recursive: true }).map(String).sort();
    const before = snap();
    await initRefusal(path.join(base, 'versions', R1, 'new'), path.join(world, 'hh'));
    await initRefusal(path.join(world, 'free'), path.join(world, 'hh'));
    expect(snap()).toEqual(before);
  });
});
