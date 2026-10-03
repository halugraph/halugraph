/**
 * Version folders and the files around them (spec §14.7 steps 6, 8, 9, 10): the completeness checks, the stable-file
 * refresh (POSIX temp + rename; Windows rename-aside, exercised here through its `platform` argument), the uninstall
 * entry's DisplayVersion command, and the clean-up's conservative rules. Temp worlds whose paths hold a space, a `'`
 * and unicode.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { installTimeValues, renderTemplate, shQuote } from '../../shared/desktop';
import { removeTree } from '../testSpawn';
import { pidAlive } from './lock';
import {
  LEFTOVER_AGE_MS,
  LINUX_ICONS,
  applyStableRefresh,
  checkPayload,
  cleanupVersions,
  displayVersionCommand,
  holdsProject,
  keepReason,
  oldAsideName,
  planStableRefresh,
  runVersionCheck,
} from './versions';
import { installStable, makeInstalled, makeWorld, snapshot, writePayload, type TestWorld } from './updateTestKit';

let w: TestWorld;
beforeEach(async () => {
  w = await makeWorld();
});
afterEach(async () => {
  await fsp.chmod(path.join(w.base, 'versions'), 0o755).catch(() => undefined);
  await removeTree(w.world);
});

const A = '0.1.0-1a4dd61';
const B = '0.1.1-2b5ee72';
const C = '0.1.2-3c6ff83';
const T0 = Date.parse('2026-10-03T12:00:00.000Z');

const v = (r: string) => path.join(w.base, 'versions', r);

describe('checkPayload / runVersionCheck', () => {
  it('a complete payload passes (files, release.json, `node bin/halugraph.js --version` exits 0)', async () => {
    await writePayload(v(B), { release: B, seq: 2 });
    expect(await checkPayload(v(B), B, { cwd: w.base })).toBeNull();
  });

  it.each(['bin/halugraph.js', 'dist/server/cli.mjs', 'dist/ui/index.html', 'templates/project/AGENTS.md', 'desktop/release.json'])('without %s it is incomplete', async (rel) => {
    await writePayload(v(B), { release: B, seq: 2, omit: [rel] });
    expect(await checkPayload(v(B), B, { cwd: w.base })).toMatch(rel === 'desktop/release.json' ? /desktop\/release\.json/ : new RegExp(`lacks ${rel.replace(/\./g, '\\.')}`));
  });

  it('a release.json that names another release is refused', async () => {
    await writePayload(v(B), { release: B, seq: 2, extra: { 'desktop/release.json': JSON.stringify({ release: C, seq: 2, channel: 'test' }) } });
    expect(await checkPayload(v(B), B, { cwd: w.base })).toBe(`the package's desktop/release.json does not name ${B}`);
  });

  it('a launcher whose --version fails is refused', async () => {
    await writePayload(v(B), { release: B, seq: 2, launcher: 'process.exit(3);\n' });
    expect(await checkPayload(v(B), B, { cwd: w.base })).toBe('bin/halugraph.js --version failed (exit 3)');
  });

  it('a launcher that hangs is killed at the injected limit', async () => {
    await writePayload(v(B), { release: B, seq: 2, launcher: 'setInterval(() => {}, 1000);\n' });
    let pid = 0;
    expect(await runVersionCheck(v(B), { cwd: w.base, timeoutMs: 300, onChild: (c) => (pid = c.pid ?? 0) })).toBe('bin/halugraph.js --version did not answer in time');
    expect(pidAlive(pid)).toBe(false);
  });

  it('the check runs outside the version folder (a working folder inside would lock it on Windows)', async () => {
    const out = path.join(w.world, 'cwd.txt');
    await writePayload(v(B), { release: B, seq: 2, launcher: `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(out)}, process.cwd());\n` });
    await runVersionCheck(v(B), { cwd: w.base });
    expect(await fsp.realpath(await fsp.readFile(out, 'utf8'))).toBe(await fsp.realpath(w.base));
  });
});

describe('the stable-file refresh — Linux', () => {
  it('renders halugraph and uninstall.sh with <B> and <H> exactly as install.sh does (installTimeValues), via temp + rename', async () => {
    await makeInstalled(w, { release: A, seq: 1 });
    await writePayload(v(B), { release: B, seq: 2 });
    const launcher = path.join(w.base, 'halugraph');
    const fd = await fsp.open(launcher, 'r');
    const before = await fsp.readFile(launcher);
    const plan = await planStableRefresh('linux', w.base, v(B), w.hh);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(await applyStableRefresh(plan.files, 'linux')).toEqual([]);
    const values = installTimeValues(w.base, w.hh);
    expect(await fsp.readFile(launcher, 'utf8')).toBe(renderTemplate(await fsp.readFile(path.join(v(B), 'desktop', 'halugraph'), 'utf8'), values));
    expect(await fsp.readFile(path.join(w.base, 'uninstall.sh'), 'utf8')).toBe(renderTemplate(await fsp.readFile(path.join(v(B), 'desktop', 'uninstall.sh'), 'utf8'), values));
    expect(await fsp.readFile(launcher, 'utf8')).toContain(`B='${w.base.replace(/'/g, `'\\''`)}'`);
    // the open descriptor still reads the old bytes: the file was replaced, not rewritten
    const old = Buffer.alloc(before.length);
    await fd.read(old, 0, before.length, 0);
    await fd.close();
    expect(old).toEqual(before);
    expect((await fsp.stat(launcher)).mode & 0o777).toBe(0o755);
    expect(fs.readdirSync(w.base).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('refreshes the .desktop entry (when it is this <B>\'s) and the icons that exist', async () => {
    await makeInstalled(w, { release: A, seq: 1 });
    await writePayload(v(B), { release: B, seq: 2 });
    const entry = path.join(w.data, 'applications', 'halugraph.desktop');
    await fsp.rm(path.join(w.data, 'icons', 'hicolor', '48x48'), { recursive: true });
    const plan = await planStableRefresh('linux', w.base, v(B), w.hh);
    if (!plan.ok) throw new Error(plan.error);
    expect(await applyStableRefresh(plan.files, 'linux')).toEqual([]);
    expect(await fsp.readFile(entry, 'utf8')).toBe(renderTemplate(await fsp.readFile(path.join(v(B), 'desktop', 'halugraph.desktop.in'), 'utf8'), installTimeValues(w.base, w.hh)));
    for (const icon of LINUX_ICONS) {
      const target = path.join(w.data, 'icons', 'hicolor', ...icon.hicolor.split('/'));
      if (icon.hicolor.startsWith('48x48')) expect(fs.existsSync(target)).toBe(false); // not made again
      else expect(await fsp.readFile(target, 'utf8')).toBe(`icon ${icon.payload} ${B}\n`);
    }
  });

  it("leaves a .desktop entry that is not this <B>'s", async () => {
    await makeInstalled(w, { release: A, seq: 1 });
    await writePayload(v(B), { release: B, seq: 2 });
    const entry = path.join(w.data, 'applications', 'halugraph.desktop');
    await fsp.writeFile(entry, '[Desktop Entry]\nExec="/opt/other/halugraph" --desktop\n');
    const plan = await planStableRefresh('linux', w.base, v(B), w.hh);
    if (!plan.ok) throw new Error(plan.error);
    expect(plan.files.map((f) => f.target)).not.toContain(entry);
  });

  it('files whose bytes are equal are not written (same inode)', async () => {
    await makeInstalled(w, { release: A, seq: 1, sameDesktop: true });
    await writePayload(v(B), { release: B, seq: 2, sameDesktop: true });
    const ino = (await fsp.stat(path.join(w.base, 'halugraph'))).ino;
    const plan = await planStableRefresh('linux', w.base, v(B), w.hh);
    expect(plan).toEqual({ ok: true, files: [] });
    expect((await fsp.stat(path.join(w.base, 'halugraph'))).ino).toBe(ino);
  });

  it('a missing launcher in the payload, or a placeholder without a value, fails the plan (before anything is written)', async () => {
    await makeInstalled(w, { release: A, seq: 1 });
    await writePayload(v(B), { release: B, seq: 2, omit: ['desktop/uninstall.sh'] });
    expect(await planStableRefresh('linux', w.base, v(B), w.hh)).toEqual({ ok: false, error: "the package's desktop/ lacks uninstall.sh" });
    await writePayload(v(C), { release: C, seq: 3, extra: { 'desktop/halugraph': '#!/bin/sh\n@@NOPE@@\n' } });
    const r = await planStableRefresh('linux', w.base, v(C), w.hh);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/@@NOPE@@/);
  });

  it.skipIf(process.platform === 'win32')('a <B> with a control character: no desktop entry refresh (install.sh writes none), the launchers still rendered (POSIX: such a name cannot exist on Windows)', async () => {
    const odd: TestWorld = { ...w, base: path.join(w.data, 'hal\nugraph') };
    await fsp.mkdir(odd.base, { recursive: true });
    await makeInstalled(odd, { release: A, seq: 1, stable: false });
    await fsp.mkdir(path.join(w.data, 'applications'), { recursive: true });
    await fsp.writeFile(path.join(w.data, 'applications', 'halugraph.desktop'), 'Exec=whatever --desktop\n');
    await writePayload(path.join(odd.base, 'versions', B), { release: B, seq: 2 });
    const plan = await planStableRefresh('linux', odd.base, path.join(odd.base, 'versions', B), w.hh);
    if (!plan.ok) throw new Error(plan.error);
    expect(plan.files.map((f) => path.relative(odd.base, f.target)).sort()).toEqual(['halugraph', 'uninstall.sh']);
    expect(plan.files.find((f) => f.target.endsWith('halugraph'))!.bytes.toString()).toContain(`B=${shQuote(odd.base)}\n`);
    // EXEC / TRYEXEC have no value then: left as they stand, byte for byte what install.sh's hlg_render writes
    await writePayload(path.join(odd.base, 'versions', C), { release: C, seq: 3, extra: { 'desktop/uninstall.sh': '#!/bin/sh\nB=@@B@@\nline=\'Exec=@@EXEC@@ --desktop\' try=@@TRYEXEC@@\n' } });
    const again = await planStableRefresh('linux', odd.base, path.join(odd.base, 'versions', C), w.hh);
    if (!again.ok) throw new Error(again.error);
    expect(again.files.find((f) => f.target.endsWith('uninstall.sh'))!.bytes.toString()).toBe(`#!/bin/sh\nB=${shQuote(odd.base)}\nline='Exec=@@EXEC@@ --desktop' try=@@TRYEXEC@@\n`);
  });
});

describe('the stable-file refresh — macOS', () => {
  it('refreshes <B>/halugraph and uninstall.sh, never ~/Applications/halugraph.app', async () => {
    await makeInstalled(w, { release: A, seq: 1, os: 'macos' });
    const app = path.join(w.home, 'Applications', 'halugraph.app');
    await fsp.mkdir(path.join(app, 'Contents', 'MacOS'), { recursive: true });
    await fsp.writeFile(path.join(app, 'Contents', 'MacOS', 'halugraph'), `#!/bin/sh\nexec '${w.base}/halugraph' --desktop\n`);
    const appBefore = await snapshot(app);
    await writePayload(v(B), { release: B, seq: 2, os: 'macos' });
    const plan = await planStableRefresh('darwin', w.base, v(B), w.hh);
    if (!plan.ok) throw new Error(plan.error);
    expect(plan.files.map((f) => path.relative(w.base, f.target)).sort()).toEqual(['halugraph', 'uninstall.sh']);
    expect(await applyStableRefresh(plan.files, 'darwin')).toEqual([]);
    expect(await snapshot(app)).toEqual(appBefore);
  });
});

describe('the stable-file refresh — Windows rules (run here through the platform argument)', () => {
  it('a differing file is renamed aside to <name>.old-<n> first, then the new one written; equal files stay', async () => {
    await makeInstalled(w, { release: A, seq: 1, os: 'windows' });
    await writePayload(v(B), { release: B, seq: 2, os: 'windows' });
    await fsp.writeFile(path.join(w.base, 'halugraph.exe.old-1'), 'an older aside');
    await fsp.writeFile(path.join(w.base, 'halugraph.ico'), `ico ${B}\n`); // already the new bytes
    const plan = await planStableRefresh('win32', w.base, v(B), w.hh);
    if (!plan.ok) throw new Error(plan.error);
    expect(plan.files.map((f) => path.relative(w.base, f.target)).sort()).toEqual([path.join('bin', 'halugraph'), path.join('bin', 'halugraph.cmd'), 'halugraph.exe']);
    expect(await applyStableRefresh(plan.files, 'win32')).toEqual([]);
    expect(await fsp.readFile(path.join(w.base, 'halugraph.exe'), 'utf8')).toBe(`MZ launcher ${B}\n`);
    expect(await fsp.readFile(path.join(w.base, 'halugraph.exe.old-2'), 'utf8')).toBe(`MZ launcher ${A}\n`);
    expect(await fsp.readFile(path.join(w.base, 'halugraph.exe.old-1'), 'utf8')).toBe('an older aside');
    expect(await fsp.readFile(path.join(w.base, 'bin', 'halugraph.cmd.old-1'), 'utf8')).toBe(`@echo off\r\nrem ${A}\r\n`);
    expect(await fsp.readFile(path.join(w.base, 'bin', 'halugraph.cmd'), 'utf8')).toBe(`@echo off\r\nrem ${B}\r\n`);
    expect(fs.existsSync(path.join(w.base, 'halugraph.ico.old-1'))).toBe(false);
  });

  it('Windows files are copied as they are (no template rendering)', async () => {
    await makeInstalled(w, { release: A, seq: 1, os: 'windows' });
    await writePayload(v(B), { release: B, seq: 2, os: 'windows', extra: { 'desktop/halugraph': '#!/bin/sh\n# @@B@@ stays\n' } });
    const plan = await planStableRefresh('win32', w.base, v(B), w.hh);
    if (!plan.ok) throw new Error(plan.error);
    await applyStableRefresh(plan.files, 'win32');
    expect(await fsp.readFile(path.join(w.base, 'bin', 'halugraph'), 'utf8')).toBe('#!/bin/sh\n# @@B@@ stays\n');
  });

  it('oldAsideName takes the first free number', () => {
    const taken = new Set(['/b/halugraph.exe.old-1', '/b/halugraph.exe.old-2']);
    expect(oldAsideName('/b/halugraph.exe', (p) => taken.has(p))).toBe('/b/halugraph.exe.old-3');
    expect(oldAsideName('/b/x', () => false)).toBe('/b/x.old-1');
  });

  it('a target that is missing is simply written', async () => {
    await makeInstalled(w, { release: A, seq: 1, os: 'windows' });
    await fsp.rm(path.join(w.base, 'bin', 'halugraph'));
    await writePayload(v(B), { release: B, seq: 2, os: 'windows' });
    const plan = await planStableRefresh('win32', w.base, v(B), w.hh);
    if (!plan.ok) throw new Error(plan.error);
    await applyStableRefresh(plan.files, 'win32');
    expect(await fsp.readFile(path.join(w.base, 'bin', 'halugraph'), 'utf8')).toBe(`#!/bin/sh\n# ${B}\n`);
    expect(fs.existsSync(path.join(w.base, 'bin', 'halugraph.old-1'))).toBe(false);
  });
});

describe('displayVersionCommand (pure)', () => {
  it('reg.exe by absolute path, the recorded key, REG_SZ, forced', () => {
    expect(displayVersionCommand({ SystemRoot: 'C:\\Windows' }, undefined, B)).toEqual({
      file: 'C:\\Windows\\System32\\reg.exe',
      args: ['add', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\halugraph', '/v', 'DisplayVersion', '/t', 'REG_SZ', '/d', B, '/f'],
    });
  });
  it('a test root key (with or without its hive) stays in HKCU', () => {
    expect(displayVersionCommand({}, 'HKCU\\Software\\halugraph-test\\run 1\\Uninstall\\halugraph', B)?.args[1]).toBe('HKCU\\Software\\halugraph-test\\run 1\\Uninstall\\halugraph');
    expect(displayVersionCommand({}, 'HKEY_CURRENT_USER\\Software\\x', B)?.args[1]).toBe('HKEY_CURRENT_USER\\Software\\x');
    expect(displayVersionCommand({}, 'Software\\halugraph-test\\t\\Uninstall\\halugraph', B)?.args[1]).toBe('HKCU\\Software\\halugraph-test\\t\\Uninstall\\halugraph');
  });
  it('never another hive', () => {
    expect(displayVersionCommand({}, 'HKLM\\Software\\x', B)).toBeNull();
    expect(displayVersionCommand({}, 'HKEY_LOCAL_MACHINE\\Software\\x', B)).toBeNull();
    expect(displayVersionCommand({}, '', B)).toBeNull();
  });
});

describe('cleanupVersions', () => {
  async function versions(...rs: string[]): Promise<void> {
    for (const r of rs) await writePayload(v(r), { release: r, seq: 1 });
  }
  const old = async (p: string) => {
    const t = new Date(T0 - LEFTOVER_AGE_MS - 1000);
    await fsp.utimes(p, t, t);
  };

  it('keeps current and the one it replaced; removes the others', async () => {
    await versions(A, B, C);
    const r = await cleanupVersions(w.base, { keep: [C, B], live: [], now: T0 });
    expect(fs.readdirSync(path.join(w.base, 'versions')).sort()).toEqual([B, C]);
    expect(r.removed).toEqual([v(A)]);
  });

  it("keeps the folder a live instance's app lies in (both canonical)", async () => {
    await versions(A, B, C);
    const link = path.join(w.world, 'link-to-versions');
    await fsp.symlink(path.join(w.base, 'versions'), link);
    const r = await cleanupVersions(w.base, { keep: [C], live: [{ app: path.join(link, A) }], now: T0 });
    expect(fs.readdirSync(path.join(w.base, 'versions')).sort()).toEqual([A, C]);
    expect(r.kept).toContainEqual({ path: v(A), why: 'a running halugraph uses it' });
  });

  it('keeps every version folder while a live instance does not say where it runs from (no app)', async () => {
    await versions(A, B, C);
    const r = await cleanupVersions(w.base, { keep: [C], live: [{ app: path.join(w.world, 'checkout') }, {}], now: T0 });
    expect(fs.readdirSync(path.join(w.base, 'versions')).sort()).toEqual([A, B, C]);
    expect(r.removed).toEqual([]);
  });

  it('never removes a version folder holding a .hlg anywhere below it', async () => {
    await versions(A, B, C);
    await fsp.mkdir(path.join(v(A), 'deep', 'my synth ✨'), { recursive: true });
    await fsp.writeFile(path.join(v(A), 'deep', 'my synth ✨', '.hlg'), 'name: x\n');
    const r = await cleanupVersions(w.base, { keep: [C], live: [], now: T0 });
    expect(fs.existsSync(v(A))).toBe(true);
    expect(fs.existsSync(v(B))).toBe(false);
    expect(r.kept).toContainEqual({ path: v(A), why: 'it holds a halugraph project' });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('keeps a version folder it cannot read all of (POSIX permissions; root reads everything)', async () => {
    await versions(A, C);
    await fsp.chmod(path.join(v(A), 'dist'), 0o000);
    try {
      await cleanupVersions(w.base, { keep: [C], live: [], now: T0 });
      expect(fs.existsSync(v(A))).toBe(true);
    } finally {
      await fsp.chmod(path.join(v(A), 'dist'), 0o755);
    }
  });

  it('removes .download / .partial leftovers older than 1 h, keeps young ones', async () => {
    await versions(C);
    const dl = path.join(w.base, 'versions', `.${A}.download`);
    const part = path.join(w.base, 'versions', `.${A}.partial`);
    const young = path.join(w.base, 'versions', `.${B}.download`);
    await fsp.writeFile(dl, 'x');
    await fsp.mkdir(path.join(part, 'bin'), { recursive: true });
    await fsp.writeFile(young, 'y');
    await old(dl);
    await old(part);
    await fsp.utimes(young, new Date(T0 - 1000), new Date(T0 - 1000));
    await cleanupVersions(w.base, { keep: [C], live: [], now: T0 });
    expect(fs.existsSync(dl)).toBe(false);
    expect(fs.existsSync(part)).toBe(false);
    expect(fs.existsSync(young)).toBe(true);
  });

  it('removes *.old-<n> files in <B> and <B>/bin', async () => {
    await versions(C);
    await fsp.mkdir(path.join(w.base, 'bin'), { recursive: true });
    for (const f of ['halugraph.exe.old-1', 'halugraph.exe.old-12', path.join('bin', 'halugraph.cmd.old-1')]) await fsp.writeFile(path.join(w.base, f), 'x');
    await fsp.writeFile(path.join(w.base, 'notes.old-x'), 'not ours');
    await cleanupVersions(w.base, { keep: [C], live: [], now: T0 });
    expect(fs.readdirSync(w.base).filter((n) => n.includes('.old-'))).toEqual(['notes.old-x']);
    expect(fs.readdirSync(path.join(w.base, 'bin'))).toEqual([]);
  });

  it('leaves entries of versions/ that are not release folders or leftovers', async () => {
    await versions(C);
    await fsp.writeFile(path.join(w.base, 'versions', 'notes.txt'), 'mine');
    await fsp.mkdir(path.join(w.base, 'versions', 'My Folder'));
    await fsp.symlink(v(C), path.join(w.base, 'versions', 'linked'));
    await cleanupVersions(w.base, { keep: [C], live: [], now: T0 });
    expect(fs.readdirSync(path.join(w.base, 'versions')).sort()).toEqual([C, 'My Folder', 'linked', 'notes.txt'].sort());
  });

  it('Windows: EBUSY / EPERM while removing means "in use": skipped, retried at the next update', async () => {
    await versions(A, B, C);
    const r = await cleanupVersions(w.base, {
      keep: [C],
      live: [],
      now: T0,
      platform: 'win32',
      rm: async (p) => {
        if (p === v(A)) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        if (p === v(B)) throw Object.assign(new Error('perm'), { code: 'EPERM' });
        await fsp.rm(p, { recursive: true, force: true });
      },
    });
    expect(r.kept).toEqual(expect.arrayContaining([{ path: v(A), why: 'in use' }, { path: v(B), why: 'in use' }]));
    expect(r.removed).toEqual([]);
  });

  it('another removal error is reported, never thrown', async () => {
    await versions(A, C);
    const r = await cleanupVersions(w.base, { keep: [C], live: [], now: T0, platform: 'linux', rm: async () => Promise.reject(Object.assign(new Error('x'), { code: 'EIO' })) });
    expect(r.kept).toEqual([{ path: v(A), why: 'could not remove it (EIO)' }]);
  });

  // POSIX only: a junction needs no rights on Windows, but this test makes a symlink (Developer Mode); the NSIS uninstaller's reparse-point check is in packaging/windows.test.ts
  it.skipIf(process.platform === 'win32')('<B>/versions linked to another disk (S-SEC-2): nothing in the link target is removed — not even release-like names — and the link is named', async () => {
    const big = path.join(w.world, 'bigdisk');
    await fsp.mkdir(big);
    await fsp.rename(path.join(w.base, 'versions'), path.join(big, 'versions')).catch(async () => fsp.mkdir(path.join(big, 'versions')));
    await fsp.symlink(path.join(big, 'versions'), path.join(w.base, 'versions'));
    await versions(A, C);
    for (const mine of ['photos', 'backup-2024', 'Music']) await fsp.mkdir(path.join(big, 'versions', mine, 'a'), { recursive: true });
    await fsp.writeFile(path.join(big, 'versions', 'photos', 'a.jpg'), 'jpg');
    const dl = path.join(big, 'versions', `.${B}.download`);
    await fsp.writeFile(dl, 'x');
    await old(dl);
    const before = await snapshot(big);
    const r = await cleanupVersions(w.base, { keep: [C], live: [], now: T0 });
    expect(await snapshot(big)).toEqual(before);
    expect(r.removed).toEqual([]);
    expect(r.kept).toEqual([{ path: path.join(w.base, 'versions'), why: 'it is a link: nothing in it is removed' }]);
    expect(await keepReason(v(A), [], process.platform)).toMatch(/is a link/);
  });

  it('a folder with a release-like name that halugraph did not make (no release.json naming it, no bin/halugraph.js + dist/server/cli.mjs) is kept (S-SEC-2)', async () => {
    await versions(C);
    for (const mine of ['photos', 'backup-2024', '0.1.0-old']) {
      await fsp.mkdir(path.join(w.base, 'versions', mine, 'bin'), { recursive: true });
      await fsp.writeFile(path.join(w.base, 'versions', mine, 'bin', 'notes.txt'), 'mine');
    }
    // half a payload still counts (an interrupted extraction renamed into place cannot happen, but a damaged one can)
    await fsp.mkdir(path.join(v(A), 'bin'), { recursive: true });
    await fsp.mkdir(path.join(v(A), 'dist', 'server'), { recursive: true });
    await fsp.writeFile(path.join(v(A), 'bin', 'halugraph.js'), '');
    await fsp.writeFile(path.join(v(A), 'dist', 'server', 'cli.mjs'), '');
    await writePayload(v(B), { release: B, seq: 1 });
    await fsp.rm(path.join(v(B), 'bin'), { recursive: true });
    const r = await cleanupVersions(w.base, { keep: [C], live: [], now: T0 });
    expect(fs.readdirSync(path.join(w.base, 'versions')).sort()).toEqual(['0.1.0-old', 'backup-2024', C, 'photos'].sort());
    expect(r.removed.sort()).toEqual([v(A), v(B)].sort());
    expect(r.kept).toContainEqual({ path: path.join(w.base, 'versions', 'photos'), why: 'it is not a halugraph version folder' });
  });

  it('a leftover name must hold a release name (.<R>.download / .<R>.partial)', async () => {
    await versions(C);
    const odd = [path.join(w.base, 'versions', '.my notes.partial'), path.join(w.base, 'versions', '..download')];
    for (const p of odd) {
      await fsp.writeFile(p, 'mine');
      await old(p);
    }
    await cleanupVersions(w.base, { keep: [C], live: [], now: T0 });
    for (const p of odd) expect(fs.existsSync(p), p).toBe(true);
  });

  it('no versions folder: nothing to do', async () => {
    expect(await cleanupVersions(w.base, { keep: [], live: [], now: T0 })).toEqual({ removed: [], kept: [] });
  });
});

describe('holdsProject', () => {
  it('finds a .hlg at any depth, not through links', async () => {
    const dir = path.join(w.world, 'h');
    await fsp.mkdir(path.join(dir, 'a', 'b'), { recursive: true });
    expect(await holdsProject(dir)).toBe(false);
    const elsewhere = path.join(w.world, 'proj');
    await fsp.mkdir(elsewhere);
    await fsp.writeFile(path.join(elsewhere, '.hlg'), '');
    await fsp.symlink(elsewhere, path.join(dir, 'a', 'link'));
    expect(await holdsProject(dir)).toBe(false);
    await fsp.writeFile(path.join(dir, 'a', 'b', '.hlg'), '');
    expect(await holdsProject(dir)).toBe(true);
  });
  it('a folder it cannot list counts as holding one (conservative)', async () => {
    expect(await holdsProject(path.join(w.world, 'missing'))).toBe(true);
  });
});

describe('installStable (kit sanity)', () => {
  it('writes the files install.sh would', async () => {
    await makeInstalled(w, { release: A, seq: 1 });
    expect(fs.existsSync(path.join(w.base, 'halugraph'))).toBe(true);
    expect(fs.existsSync(path.join(w.data, 'applications', 'halugraph.desktop'))).toBe(true);
    await installStable(w, v(A), 'linux');
  });
});
