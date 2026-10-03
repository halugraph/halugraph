/**
 * `uninstall.sh` (`halugraph uninstall`, `install.sh --uninstall`; spec §14.4; installers WP7) under dash, bash and
 * busybox sh: after an install and an uninstall the home folder is byte for byte as before the install (modes too,
 * folders the install created included); a version folder holding a project, a foreign command and a foreign app entry
 * are kept and named; the refusals; the detached run inside halugraph's own terminal (asserted by order, not time).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DESKTOP_TEXT, fillText, installPaths, renderTemplate, shQuote, type DesktopOs } from '../src/shared/desktop';
import { removeTree } from '../src/server/testSpawn';
import {
  R1,
  R2,
  SHELLS,
  UNINSTALL_SH,
  buildRender,
  fakeRuns,
  makeRelease,
  makeWorld,
  noFakeUname,
  putInstallSh,
  runProgram,
  runSh,
  snapshot,
  startServer,
  until,
  type FakeOptions,
  type Release,
  type Served,
  type ShellKind,
  type World,
} from './posixTestKit';

let server: Served;
let dir: string;
let rel1: Release;
let rel2: Release;

beforeAll(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-posix-uninstall '));
  server = await startServer();
  rel1 = await makeRelease(dir, server, R1, { seq: 1 });
  rel2 = await makeRelease(dir, server, R2, { seq: 2 });
}, 60_000);
afterAll(async () => {
  await server?.close();
  if (dir) await removeTree(dir);
});

const worlds: World[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.dispose();
});
async function world(shell: ShellKind, fakes: FakeOptions = {}, opts: { homeName?: string } = {}): Promise<World> {
  const w = await makeWorld(shell, fakes, opts);
  worlds.push(w);
  await fsp.mkdir(path.join(w.home, 'Desktop'));
  return w;
}

const read = (p: string) => fs.readFileSync(p, 'utf8');
const exists = (p: string) => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};
const pathsOf = (w: World, os: DesktopOs = 'linux', env: Record<string, string | undefined> = {}) => installPaths(os === 'macos' ? 'darwin' : 'linux', { ...w.env, ...env })!;
const LAST = `${DESKTOP_TEXT.uninstallLeftovers}\n${DESKTOP_TEXT.uninstallDone}\n`;

async function install(w: World, rel: Release, args: string[] = [], env: Record<string, string | undefined> = {}) {
  const r = await runSh(w, putInstallSh(w, rel.installSh, `install-${rel.release}.sh`), args, { env: { HALUGRAPH_DOWNLOAD_URL: server.origin, ...env } });
  expect(r.stderr.replace(/^halugraph: macOS support is a preview.*\n/, '')).toBe('');
  expect(r.code).toBe(0);
  return r;
}

/** `halugraph uninstall …` through the installed command (the launcher hands over to uninstall.sh, no Node needed). */
function uninstall(w: World, args: string[] = ['--yes'], env: Record<string, string | undefined> = {}, os: DesktopOs = 'linux') {
  const all: Record<string, string> = { ...w.env };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete all[k];
  else all[k] = v;
  return runProgram(pathsOf(w, os, env).command!, ['uninstall', ...args], { env: all });
}

/** A desktop start (the log and the recent folders a real one leaves), finished before the uninstall. */
async function desktopStart(w: World) {
  const p = pathsOf(w);
  const r = await runProgram(p.command!, ['--desktop', path.join(w.home, 'proj')], { env: w.env });
  expect(r.code).toBe(0);
  await until(() => fakeRuns(w).some((x) => x.phase === 'end' && x.argv.includes('--desktop')));
  await fsp.writeFile(p.recentFile, `${JSON.stringify({ folders: [path.join(w.home, 'proj')] }, null, 2)}\n`);
}

describe.each(SHELLS)('uninstall under $name', (shell) => {
  it('after install and uninstall --yes the home folder is as before (modes, created folders); only this install’s servers stopped', async () => {
    const w = await world(shell);
    const before = snapshot(w.home);
    await install(w, rel1);
    await install(w, rel2);
    await desktopStart(w);
    const p = pathsOf(w);
    expect(fs.readdirSync(p.logsDir).length).toBe(1);
    const r = await uninstall(w);
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(snapshot(w.home)).toEqual(before);
    expect(r.stdout.endsWith(LAST)).toBe(true);
    expect(r.stdout).toContain(`removed ${path.join(p.base, 'versions', R1)}\n`);
    expect(r.stdout).toContain(`removed ${p.base}\n`);
    const stops = fakeRuns(w).filter((x) => x.argv[0] === 'stop' && x.phase === 'start');
    expect(stops.map((x) => [x.argv, x.home])).toEqual([[['stop', '--all', '--app-under', p.base], p.home]]);
  });

  it('keeps a version folder that holds a project, and <B> with it, and names it', async () => {
    const w = await world(shell);
    const before = snapshot(w.home);
    await install(w, rel1);
    const p = pathsOf(w);
    const proj = path.join(p.base, 'versions', R1, 'x', 'my project');
    await fsp.mkdir(proj, { recursive: true });
    await fsp.writeFile(path.join(proj, '.hlg'), 'name: mine\n');
    const r = await uninstall(w);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`${fillText(DESKTOP_TEXT.uninstallKeptProject, { path: path.join(p.base, 'versions', R1) })}\n`);
    expect(r.stdout).toContain(`kept ${p.base}: it is not empty\n`);
    expect(read(path.join(proj, '.hlg'))).toBe('name: mine\n');
    // everything else is gone: what remains is the project's version folder and the folders above it
    const left = Object.keys(snapshot(w.home)).filter((k) => !(k in before));
    const rel = (q: string) => path.relative(w.home, q);
    const keep = new Set<string>();
    for (let q = proj; q.startsWith(`${w.home}/`); q = path.dirname(q)) keep.add(rel(q));
    for (const f of fs.readdirSync(path.join(p.base, 'versions', R1), { recursive: true }) as string[]) keep.add(rel(path.join(p.base, 'versions', R1, f)));
    expect(left.filter((k) => !keep.has(k))).toEqual([]);
    expect(exists(p.command!)).toBe(false);
    expect(exists(p.desktopEntry!)).toBe(false);
  });

  it('<B>/versions linked to another disk (S-SEC-2): nothing in the link target is removed, release-like names included; the link is named', async () => {
    const w = await world(shell);
    await install(w, rel1);
    const p = pathsOf(w);
    const big = path.join(w.dir, 'bigdisk');
    await fsp.mkdir(big);
    await fsp.rename(path.join(p.base, 'versions'), path.join(big, 'versions'));
    await fsp.symlink(path.join(big, 'versions'), path.join(p.base, 'versions'));
    for (const mine of ['photos', 'Music', 'backup-2024']) {
      await fsp.mkdir(path.join(big, 'versions', mine));
      await fsp.writeFile(path.join(big, 'versions', mine, 'a.jpg'), 'mine');
    }
    await fsp.mkdir(path.join(big, 'versions', `.${R2}.partial`));
    const before = snapshot(big);
    const r = await uninstall(w);
    expect(r.code).toBe(0);
    expect(snapshot(big)).toEqual(before);
    expect(r.stdout).toContain(`kept ${path.join(p.base, 'versions')}: it is a link — nothing in it was removed\n`);
    expect(r.stdout).not.toContain(`removed ${path.join(p.base, 'versions')}/`);
  });

  it('a folder in versions/ that halugraph did not make is kept and named, even with a release-like name (S-SEC-2)', async () => {
    const w = await world(shell);
    await install(w, rel1);
    const p = pathsOf(w);
    for (const mine of ['photos', '0.9.0-old']) {
      await fsp.mkdir(path.join(p.base, 'versions', mine, 'bin'), { recursive: true });
      await fsp.writeFile(path.join(p.base, 'versions', mine, 'bin', 'notes.txt'), 'mine');
    }
    const r = await uninstall(w);
    expect(r.code).toBe(0);
    for (const mine of ['photos', '0.9.0-old']) {
      expect(read(path.join(p.base, 'versions', mine, 'bin', 'notes.txt'))).toBe('mine');
      expect(r.stdout).toContain(`kept ${path.join(p.base, 'versions', mine)}: it is not halugraph's\n`);
    }
    expect(r.stdout).toContain(`removed ${path.join(p.base, 'versions', R1)}\n`);
  });

  it('refuses without install.json, and without a terminal to ask on (nothing removed)', async () => {
    const w = await world(shell);
    const fake = path.join(w.dir, 'not an install');
    await fsp.mkdir(fake);
    await fsp.writeFile(path.join(fake, 'keep.txt'), 'x');
    const script = path.join(fake, 'uninstall.sh');
    await fsp.writeFile(script, renderTemplate(buildRender(read(UNINSTALL_SH)), { B: shQuote(fake), H: shQuote(path.join(w.home, '.halugraph')) }));
    const r = await runSh(w, script, ['--yes']);
    expect(r.stderr).toBe(`halugraph: ${fillText(DESKTOP_TEXT.uninstallNotInstall, { B: fake })}\n`);
    expect(r.code).toBe(1);
    expect(fs.readdirSync(fake).sort()).toEqual(['keep.txt', 'uninstall.sh']);

    await install(w, rel1);
    const after = snapshot(w.home);
    const q = await uninstall(w, []);
    expect(q.stderr).toBe('halugraph: no terminal to ask on — nothing removed; to remove halugraph, run: halugraph uninstall --yes\n');
    expect(q.code).toBe(1);
    expect(snapshot(w.home)).toEqual(after);
  });

  const SCRIPT = fs.existsSync('/usr/bin/script') ? '/usr/bin/script' : null;
  it.skipIf(!SCRIPT)(SCRIPT ? 'asks on the terminal: n keeps everything, y removes' : 'the terminal question — skipped: util-linux script(1) is not installed', async () => {
    const w = await world(shell);
    const before = snapshot(w.home);
    await install(w, rel1);
    const p = pathsOf(w);
    const after = snapshot(w.home);
    const ask = (answer: string) =>
      runProgram(SCRIPT!, ['-qec', `${shQuote(p.command!)} uninstall`, '/dev/null'], { env: { ...w.env, SHELL: path.join(w.sys, 'sh') }, input: `${answer}\n` });
    const no = await ask('n');
    expect(no.stdout).toContain(fillText(DESKTOP_TEXT.uninstallConfirmPosix, { B: p.base }));
    expect(no.code).toBe(1);
    expect(snapshot(w.home)).toEqual(after);
    const yes = await ask('y');
    expect(yes.stdout).toContain(DESKTOP_TEXT.uninstallDone);
    expect(yes.code).toBe(0);
    expect(snapshot(w.home)).toEqual(before);
  });

  it('install.sh --uninstall finds the install through the command when XDG_DATA_HOME changed since; none: uninstallNotFound', async () => {
    const w = await world(shell);
    const before = snapshot(w.home);
    const xdg = path.join(w.home, 'old data');
    await install(w, rel1, [], { XDG_DATA_HOME: xdg });
    const sh = putInstallSh(w, rel1.installSh);
    const r = await runSh(w, sh, ['--uninstall', '--yes'], { env: { XDG_DATA_HOME: path.join(w.home, 'new data') } });
    expect(r.stderr).toBe('');
    expect(r.stdout.endsWith(LAST)).toBe(true);
    expect(r.code).toBe(0);
    // the folders the install made for XDG_DATA_HOME (and the variable's own folder) are gone
    expect(snapshot(w.home)).toEqual(before);
    const none = await runSh(w, sh, ['--uninstall', '--yes']);
    expect(none.stderr).toBe(`halugraph: ${DESKTOP_TEXT.uninstallNotFound}\n`);
    expect(none.code).toBe(1);
  });

  it('keeps a foreign ~/.local/bin/halugraph, and an app entry or desktop icon that is not this install’s', async () => {
    const w = await world(shell);
    const cmd = path.join(w.home, '.local', 'bin', 'halugraph');
    await fsp.mkdir(path.dirname(cmd), { recursive: true });
    await fsp.writeFile(cmd, '#!/bin/sh\necho mine\n', { mode: 0o755 });
    const i = await runSh(w, putInstallSh(w, rel1.installSh), [], { env: { HALUGRAPH_DOWNLOAD_URL: server.origin } });
    expect(i.code).toBe(0);
    const p = pathsOf(w);
    const entry = read(p.desktopEntry!).replace(/^Exec=.*$/m, 'Exec=/opt/other/halugraph --desktop');
    await fsp.writeFile(p.desktopEntry!, entry);
    // (the install said: ~/.local/bin/halugraph is another halugraph)
    // the command is not this install's, so `halugraph` is the foreign one: run the uninstaller itself
    const u = await runSh(w, path.join(p.base, 'uninstall.sh'), ['--yes']);
    expect(u.stderr).toBe('');
    expect(u.code).toBe(0);
    expect(u.stdout).toContain(`kept ${cmd}: it is another halugraph's command\n`);
    expect(u.stdout).toContain(`kept ${p.desktopEntry}: it is not this halugraph's\n`);
    expect(u.stdout).toContain(`removed the desktop icon ${path.join(w.home, 'Desktop', 'halugraph.desktop')}\n`);
    expect(read(cmd)).toBe('#!/bin/sh\necho mine\n');
    expect(read(p.desktopEntry!)).toBe(entry);
    expect(exists(p.base)).toBe(false);
  });

  it('works without Node (the stop is skipped); a Node-rewritten install.json (update --off) still names the folders it made', async () => {
    const w = await world(shell, { node: null });
    const before = snapshot(w.home);
    await install(w, rel1);
    const p = pathsOf(w);
    const file = path.join(p.base, 'install.json');
    const json = JSON.parse(read(file));
    await fsp.writeFile(file, `﻿${JSON.stringify({ ...json, autoUpdate: false, future: { a: [1] } }, null, 2)}\n`);
    const r = await uninstall(w);
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(fakeRuns(w)).toEqual([]);
    expect(snapshot(w.home)).toEqual(before);
  });

  it('a stop that hangs is ended at the (injected) limit, and the removal goes on', async () => {
    const w = await world(shell);
    const before = snapshot(w.home);
    await install(w, rel1);
    const never = path.join(w.dir, 'never');
    const r = await uninstall(w, ['--yes'], { HALUGRAPH_TEST_STOP_LIMIT: '1', HLG_WAIT_FOR: never, HLG_WAIT_CAP_MS: '20000' });
    expect(r.code).toBe(0);
    expect(r.stdout.endsWith(LAST)).toBe(true);
    expect(snapshot(w.home)).toEqual(before);
    const stop = fakeRuns(w).filter((x) => x.argv[0] === 'stop');
    expect(stop.map((x) => x.phase)).toEqual(['start']);
    expect(() => process.kill(stop[0].pid, 0)).toThrow();
  });

  it('inside halugraph’s own terminal it goes on detached: the job outlives the parent, in its own session', async () => {
    const w = await world(shell);
    const before = snapshot(w.home);
    await install(w, rel1);
    const go = path.join(w.dir, 'go');
    const r = await uninstall(w, ['--yes'], { TERM_PROGRAM: 'halugraph', HLG_WAIT_FOR: go, HLG_WAIT_CAP_MS: '20000' });
    // the parent has exited (r is its result) before the job's stop could end: the stop waits for `go`
    expect(r.code).toBe(0);
    const m = /^(.*)\n$/.exec(r.stdout);
    expect(m).not.toBeNull();
    const log = m![1].slice(DESKTOP_TEXT.uninstallDetached.indexOf('<log>'));
    expect(r.stdout).toBe(`${fillText(DESKTOP_TEXT.uninstallDetached, { log })}\n`);
    // S-SEC-8: a new file of mktemp's (0600, an unpredictable name), never one somebody else made in the shared folder
    expect(log).toMatch(new RegExp(`^${w.tmp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/halugraph-uninstall-[A-Za-z0-9]{10}$`));
    expect(fs.lstatSync(log).isFile()).toBe(true);
    expect(fs.statSync(log).mode & 0o777).toBe(0o600);
    await until(() => fakeRuns(w).some((x) => x.argv[0] === 'stop'));
    expect(fakeRuns(w).some((x) => x.argv[0] === 'stop' && x.phase === 'end')).toBe(false);
    expect(exists(pathsOf(w).base)).toBe(true);
    await fsp.writeFile(go, '');
    await until(() => exists(log) && read(log).endsWith(LAST));
    const stop = fakeRuns(w).find((x) => x.argv[0] === 'stop')!;
    const ownSid = spawnSync('ps', ['-o', 'sid=', '-p', String(process.pid)], { encoding: 'utf8' }).stdout.trim();
    expect(stop.sid).toMatch(/^\d+$/);
    expect(stop.sid).not.toBe(String(r.pid)); // the parent's session (runProgram starts it as a session leader)
    expect(stop.sid).not.toBe(ownSid);
    expect(snapshot(w.home)).toEqual(before);
  });
});

describe.each(SHELLS.filter((s) => !noFakeUname(s)))('uninstall on macOS (faked uname) under $name', (shell) => {
  it('unregisters and removes ~/Applications/halugraph.app when its executable names <B>; keeps another one', async () => {
    const w = await world(shell, { uname: 'Darwin', xcodeSelect: 0 });
    const before = snapshot(w.home);
    await install(w, rel1);
    const p = pathsOf(w, 'macos');
    const r = await uninstall(w, ['--yes'], {}, 'macos');
    expect(r.code).toBe(0);
    expect(w.records('lsregister')).toEqual([`-f ${p.appBundle}`, `-u ${p.appBundle}`]);
    expect(r.stdout).toContain(`removed the app ${p.appBundle}\n`);
    expect(snapshot(w.home)).toEqual(before);

    await install(w, rel1);
    const exe = path.join(p.appBundle!, 'Contents', 'MacOS', 'halugraph');
    await fsp.writeFile(exe, "#!/bin/sh\nexec '/elsewhere/halugraph'/halugraph --desktop\n");
    const again = await uninstall(w, ['--yes'], {}, 'macos');
    expect(again.code).toBe(0);
    expect(again.stdout).toContain(`kept ${p.appBundle}: it is not this halugraph's\n`);
    expect(exists(exe)).toBe(true);
  });
});

if (SHELLS.some(noFakeUname)) {
  describe.skip('uninstall on macOS (faked uname) under busybox — skipped: busybox sh runs its own uname applet, so a fake cannot stand in', () => {
    it('the macOS uninstall', () => {});
  });
}
