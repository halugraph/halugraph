/**
 * `install.sh` on Linux and (faked) macOS (spec §14.4; installers WP7), under dash, bash and busybox sh, against a
 * loopback HTTP server with tiny archives made by the system `tar`, in temp worlds (own `HOME`, `TMPDIR`, a `PATH` of
 * fakes plus exactly the system tools the script may use; busybox's own tools in the busybox world, with wget for
 * curl). Never the network, never the real home folder.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DESKTOP_TEXT,
  dependencyRow,
  fillText,
  installPaths,
  installTimeValues,
  parseInstallJson,
  renderTemplate,
  reportDetail,
  reportLine,
  shQuote,
  type DependencyStatus,
  type DesktopOs,
  type ReportRowId,
} from '../src/shared/desktop';
import { removeTree } from '../src/server/testSpawn';
import {
  APP_SH_IN,
  DESKTOP_IN,
  FAKE_ICONS,
  LAUNCHER,
  PYTHON3,
  R1,
  R2,
  DIR_MODE,
  SHELLS,
  UNINSTALL_SH,
  buildRender,
  noFakeUname,
  makeRelease,
  makeWorld,
  putInstallSh,
  renderInstallShStub,
  runProgram,
  runSh,
  snapshot,
  startServer,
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
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-posix-releases '));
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
async function world(shell: ShellKind, fakes: FakeOptions = {}, opts: { homeName?: string; desktop?: boolean } = {}): Promise<World> {
  const w = await makeWorld(shell, fakes, opts);
  worlds.push(w);
  if (opts.desktop ?? true) await fsp.mkdir(path.join(w.home, 'Desktop'));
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

/** Runs the rendered install.sh of `rel` in the world, downloading from the loopback server. */
function install(w: World, rel: Release, args: string[] = [], env: Record<string, string | undefined> = {}) {
  return runSh(w, putInstallSh(w, rel.installSh, `install-${rel.release}.sh`), args, { env: { HALUGRAPH_DOWNLOAD_URL: server.origin, ...env } });
}

const pathsOf = (w: World, os: DesktopOs = 'linux', env: Record<string, string | undefined> = {}) =>
  installPaths(os === 'macos' ? 'darwin' : 'linux', { ...w.env, ...env })!;

const row = (id: ReportRowId, os: DesktopOs, status: DependencyStatus, found?: string) => {
  const r = dependencyRow(id, os, { status, ...(found !== undefined ? { found } : {}) });
  return reportLine(status, r.label, reportDetail(r));
};
const OK_ROWS = (os: DesktopOs) => [row('node', os, 'ok', '22.20.0'), row('git', os, 'ok', '2.44.0'), row('python', os, 'ok', '3.12.3'), row('agent', os, 'ok', 'claude')];

const tilde = (w: World, p: string) => (p.startsWith(`${w.home}/`) ? `~/${p.slice(w.home.length + 1)}` : p);
const line = (label: string, value: string) => `  ${label.padEnd(15)}${value}`;
const HINT = (file: string) => ['', '~/.local/bin is not on your PATH yet; to use the halugraph command, run:', `  echo 'export PATH="$HOME/.local/bin:$PATH"' >> ${file}`];

/** The summary and the report of spec §14.4, byte for byte. */
function expectedOutput(o: { release: string; base: string; command?: string | null; entry?: string | null; icon?: string | null; updates?: boolean; hint?: string[]; rows: string[] }): string {
  const lines = [fillText(DESKTOP_TEXT.installSummary, { R: o.release, B: o.base })];
  if (o.command) lines.push(line(DESKTOP_TEXT.installCommand, o.command));
  if (o.entry) lines.push(line(DESKTOP_TEXT.installAppMenu, o.entry));
  if (o.icon) lines.push(line(DESKTOP_TEXT.installDesktopIconLine, o.icon));
  if (o.updates ?? true) lines.push(line(DESKTOP_TEXT.installUpdatesLine, DESKTOP_TEXT.installUpdates));
  lines.push(...(o.hint ?? []), '', DESKTOP_TEXT.installNeedsHeading, ...o.rows, '', DESKTOP_TEXT.installOpen);
  return `${lines.join('\n')}\n`;
}

const err = (text: string) => `halugraph: ${text}\n`;

/** The folders below `root` that exist in `after` and not in `before` (absolute). */
const newDirs = (root: string, before: Record<string, string>, after: Record<string, string>) =>
  Object.keys(after)
    .filter((k) => after[k].startsWith('dir') && !(k in before))
    .map((k) => path.join(root, k));

describe.each(SHELLS)('install.sh under $name', (shell) => {
  it('installs: the layout of §14.4, the command, the app entry, the icons, the desktop icon, install.json, the summary', async () => {
    const w = await world(shell, { agents: ['claude'] });
    const outside = [w.home, w.tmp, w.rec, path.join(w.dir, 'srv')];
    const outsideBefore = snapshot(w.dir, outside);
    const homeBefore = snapshot(w.home);
    const r = await install(w, rel1);
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    const p = pathsOf(w);
    const B = p.base;
    const v = path.join(B, 'versions', R1);
    // the release's folder: the payload, unpacked with its modes
    expect(read(path.join(v, 'desktop', 'release.json'))).toContain(`"release": "${R1}"`);
    expect(fs.statSync(path.join(v, 'bin', 'halugraph.js')).mode & 0o777).toBe(0o755);
    expect(fs.readdirSync(path.join(B, 'versions'))).toEqual([R1]);
    expect(read(path.join(B, 'current'))).toBe(`${R1}\n`);
    // the launcher and the uninstaller, rendered as the updater renders them (installTimeValues)
    const values = installTimeValues(B, p.home);
    expect(read(path.join(B, 'halugraph'))).toBe(renderTemplate(buildRender(read(LAUNCHER)), values));
    expect(read(path.join(B, 'uninstall.sh'))).toBe(renderTemplate(buildRender(read(UNINSTALL_SH)), values));
    expect(fs.statSync(path.join(B, 'halugraph')).mode & 0o777).toBe(0o755);
    expect(read(path.join(B, 'node-path'))).toBe(`${path.join(w.bin, 'node')}\n`);
    // the command
    expect(fs.readlinkSync(p.command!)).toBe(path.join(B, 'halugraph'));
    // the app entry, the icons and the desktop icon
    const entry = renderTemplate(buildRender(read(DESKTOP_IN)), values);
    expect(read(p.desktopEntry!)).toBe(entry);
    expect(fs.statSync(p.desktopEntry!).mode & 0o777).toBe(0o644);
    expect(read(path.join(p.iconsDir!, 'scalable', 'apps', 'halugraph.svg'))).toBe(FAKE_ICONS['desktop/halugraph.svg']);
    for (const s of [48, 128, 256]) expect(read(path.join(p.iconsDir!, `${s}x${s}`, 'apps', 'halugraph.png'))).toBe(FAKE_ICONS[`desktop/halugraph-${s}.png` as 'desktop/halugraph-48.png']);
    const icon = path.join(w.home, 'Desktop', 'halugraph.desktop');
    expect(read(icon)).toBe(entry);
    expect(fs.statSync(icon).mode & 0o777).toBe(0o755);
    expect(w.records('gio')).toEqual([`set ${icon} metadata::trusted true`]);
    // install.json: as Node writes it; "created" = exactly the folders that did not exist
    const text = read(path.join(B, 'install.json'));
    const json = JSON.parse(text);
    expect(text).toBe(`${JSON.stringify(json, null, 2)}\n`);
    expect(parseInstallJson(json)).not.toBeNull();
    // base: <B> as written into the launcher and the uninstaller (the updater renders them with it again, S-SEC-4)
    expect({ ...json, created: undefined }).toEqual({ schema: 1, source: server.origin, autoUpdate: true, installer: 'install.sh', home: p.home, desktopIcon: true, base: B, created: undefined });
    const made = newDirs(w.home, homeBefore, snapshot(w.home)).filter((d) => !d.startsWith(`${B}/`));
    expect([...json.created].sort()).toEqual([...made, p.home, p.desktopDir, p.logsDir].sort());
    // the summary and the report
    expect(r.stdout).toBe(
      expectedOutput({ release: R1, base: B, command: '~/.local/bin/halugraph', entry: 'halugraph', icon: '~/Desktop/halugraph.desktop', hint: HINT('~/.profile'), rows: OK_ROWS('linux') }),
    );
    // nothing written outside HOME and TMPDIR, and the temp folder is gone
    expect(snapshot(w.dir, outside)).toEqual(outsideBefore);
    expect(fs.readdirSync(w.tmp)).toEqual([]);
    // the download: one request, for the hashed URL of the Linux archive
    expect(server.requests).toContain(`/_/dl/${rel1.linux.sha256.slice(0, 16)}/${rel1.linux.name}`);
  });

  it('the installed command runs the release (the launcher finds the Node recorded at install)', async () => {
    const w = await world(shell);
    expect((await install(w, rel1)).code).toBe(0);
    const p = pathsOf(w);
    // without node on the PATH: <B>/node-path
    w.drop('node');
    const nodeAt = path.join(w.dir, 'nodes', 'node');
    await fsp.mkdir(path.dirname(nodeAt));
    await fsp.rename(path.join(w.bin, 'node'), nodeAt);
    await fsp.writeFile(path.join(p.base, 'node-path'), `${nodeAt}\n`);
    const r = await runProgram(p.command!, ['--version'], { env: w.env });
    expect(r.stdout).toBe(`${R1}\n`);
    expect(r.code).toBe(0);
  });

  it('the desktop icon only when the Desktop folder exists and is not $HOME; --no-desktop-icon', async () => {
    const cases: { name: string; fakes: FakeOptions; desktop: boolean; args: string[]; icon: boolean }[] = [
      { name: 'no Desktop folder', fakes: {}, desktop: false, args: [], icon: false },
      { name: 'xdg-user-dir prints $HOME', fakes: { desktopDir: '<HOME>' }, desktop: true, args: [], icon: false },
      { name: 'xdg-user-dir prints $HOME/', fakes: { desktopDir: '<HOME>/' }, desktop: true, args: [], icon: false },
      { name: '--no-desktop-icon', fakes: {}, desktop: true, args: ['--no-desktop-icon'], icon: false },
      { name: 'no xdg-user-dir, ~/Desktop exists', fakes: { desktopDir: null }, desktop: true, args: [], icon: true },
      { name: 'xdg-user-dir names another folder', fakes: { desktopDir: '<HOME>/Schreibtisch' }, desktop: false, args: [], icon: true },
    ];
    for (const c of cases) {
      const w = await world(shell, {}, { desktop: c.desktop });
      if (c.fakes.desktopDir !== undefined) {
        const d = c.fakes.desktopDir === null ? null : c.fakes.desktopDir.replace('<HOME>', w.home);
        if (d === null) fs.rmSync(path.join(w.bin, 'xdg-user-dir'));
        else {
          w.fake('xdg-user-dir', `[ "$1" = DESKTOP ] && printf '%s\\n' '${d}'\n`);
          await fsp.mkdir(d, { recursive: true });
        }
      }
      const homeBefore = snapshot(w.home);
      const r = await install(w, rel1, c.args);
      expect(r.code, c.name).toBe(0);
      const icons = Object.keys(snapshot(w.home)).filter((k) => k.endsWith('halugraph.desktop') && !k.includes('applications'));
      const desk = c.fakes.desktopDir ? c.fakes.desktopDir.replace('<HOME>', w.home).replace(/\/$/, '') : path.join(w.home, 'Desktop');
      expect(icons, c.name).toEqual(c.icon ? [path.relative(w.home, path.join(desk, 'halugraph.desktop'))] : []);
      const json = JSON.parse(read(path.join(pathsOf(w).base, 'install.json')));
      expect(json.desktopIcon, c.name).toBe(c.icon);
      expect(w.records('gio').length, c.name).toBe(c.icon ? 1 : 0);
      expect(r.stdout.includes(DESKTOP_TEXT.installDesktopIconLine), c.name).toBe(c.icon);
      expect(Object.keys(homeBefore).every((k) => k in snapshot(w.home)), c.name).toBe(true);
    }
  });

  it('refuses as root, on another system, a damaged download, a non-loopback http URL, a foreign <B> — and writes nothing', async () => {
    const wrongBytes = Buffer.alloc(rel1.linux.size, 1);
    const cases: { name: string; fakes?: FakeOptions; env?: Record<string, string>; prepare?: (w: World) => Promise<void>; text: (w: World) => string; served?: Buffer }[] = [
      { name: 'root', fakes: { uid: '0' }, text: () => DESKTOP_TEXT.installRoot },
      { name: 'Windows', fakes: { uname: 'MINGW64_NT-10.0-19045' }, text: () => fillText(DESKTOP_TEXT.installWindowsOs, { P: 'https://halugraph.com' }) },
      { name: 'FreeBSD', fakes: { uname: 'FreeBSD' }, text: () => fillText(DESKTOP_TEXT.installWindowsOs, { P: 'https://halugraph.com' }) },
      { name: 'SHA-256 differs', served: wrongBytes, text: () => DESKTOP_TEXT.installChecksum },
      { name: 'truncated', served: fs.readFileSync(rel1.linux.file).subarray(0, 100), text: () => DESKTOP_TEXT.installChecksum },
      { name: 'http to another host', env: { HALUGRAPH_DOWNLOAD_URL: 'http://example.com' }, text: () => 'HALUGRAPH_DOWNLOAD_URL must be https://… or a loopback http:// URL — nothing was installed' },
      { name: 'http, upper-case LOCALHOST', env: { HALUGRAPH_DOWNLOAD_URL: 'http://LOCALHOST:1' }, text: () => 'HALUGRAPH_DOWNLOAD_URL must be https://… or a loopback http:// URL — nothing was installed' },
      { name: 'http with user info', env: { HALUGRAPH_DOWNLOAD_URL: 'http://evil@127.0.0.1:1' }, text: () => 'HALUGRAPH_DOWNLOAD_URL must be https://… or a loopback http:// URL — nothing was installed' },
      {
        name: 'a foreign, non-empty <B>',
        prepare: async (w) => {
          await fsp.mkdir(pathsOf(w).base, { recursive: true });
          await fsp.writeFile(path.join(pathsOf(w).base, 'notes.txt'), 'mine');
        },
        text: (w) => fillText(DESKTOP_TEXT.installForeign, { B: pathsOf(w).base }),
      },
      {
        name: '<B> is a file',
        prepare: async (w) => {
          await fsp.mkdir(path.dirname(pathsOf(w).base), { recursive: true });
          await fsp.writeFile(pathsOf(w).base, 'mine');
        },
        text: (w) => fillText(DESKTOP_TEXT.installForeign, { B: pathsOf(w).base }),
      },
    ];
    for (const c of cases) {
      if (c.fakes && noFakeUname(shell)) continue; // (the title of the test below names these)
      const w = await world(shell, c.fakes ?? {});
      await c.prepare?.(w);
      const skip = [w.rec, path.join(w.dir, 'srv')];
      const before = snapshot(w.dir, skip);
      const urlPath = `/_/dl/${rel1.linux.sha256.slice(0, 16)}/${rel1.linux.name}`;
      if (c.served) server.serve(urlPath, c.served);
      try {
        const r = await install(w, rel1, [], c.env ?? {});
        expect(r.stderr, c.name).toBe(err(c.text(w)));
        expect(r.stdout, c.name).toBe('');
        expect(r.code, c.name).toBe(1);
        expect(snapshot(w.dir, skip), c.name).toEqual(before);
      } finally {
        if (c.served) server.serve(urlPath, fs.readFileSync(rel1.linux.file));
      }
    }
  });

  it('an empty <B> is fine (and not "created"); an app-entry folder that cannot be written: no entry, a line, the rest installed', async () => {
    const w = await world(shell);
    const p = pathsOf(w);
    await fsp.mkdir(p.base, { recursive: true });
    await fsp.writeFile(p.applicationsDir!, 'not a folder');
    const r = await install(w, rel1);
    expect(r.stderr).toBe(err(`no app entry: ${path.dirname(p.base)} cannot be written`));
    expect(r.code).toBe(0);
    expect(read(path.join(p.base, 'current'))).toBe(`${R1}\n`);
    expect(JSON.parse(read(path.join(p.base, 'install.json'))).created).not.toContain(p.base);
    expect(r.stdout).not.toContain(DESKTOP_TEXT.installAppMenu);
    expect(r.stdout).not.toContain(DESKTOP_TEXT.installDesktopIconLine);
  });

  it('accepts http://<name>.localhost:<port> (the test channel)', async () => {
    const w = await world(shell);
    const r = await install(w, rel1, [], { HALUGRAPH_DOWNLOAD_URL: `http://hlg.localhost:${server.port}/` });
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(JSON.parse(read(path.join(pathsOf(w).base, 'install.json'))).source).toBe(`http://hlg.localhost:${server.port}`);
  });

  it('a second run changes nothing (idempotent); a newer release goes in next to the first', async () => {
    const w = await world(shell);
    const r1 = await install(w, rel1);
    expect(r1.code).toBe(0);
    const after1 = snapshot(w.home);
    const created1 = JSON.parse(read(path.join(pathsOf(w).base, 'install.json'))).created;
    const again = await install(w, rel1);
    expect(again.code).toBe(0);
    expect(again.stdout).toBe(r1.stdout);
    expect(snapshot(w.home)).toEqual(after1);
    const r2 = await install(w, rel2);
    expect(r2.stderr).toBe('');
    expect(r2.code).toBe(0);
    const B = pathsOf(w).base;
    expect(fs.readdirSync(path.join(B, 'versions')).sort()).toEqual([R1, R2].sort());
    expect(read(path.join(B, 'current'))).toBe(`${R2}\n`);
    expect(read(path.join(B, 'versions', R1, 'desktop', 'release.json'))).toContain(R1);
    expect(r2.stdout.split('\n')[0]).toBe(fillText(DESKTOP_TEXT.installSummary, { R: R2, B }));
    // the earlier list of created folders is kept
    expect(JSON.parse(read(path.join(B, 'install.json'))).created).toEqual(created1);
  });

  it('a re-run keeps autoUpdate off, the folders of the first install and keys it does not know (Node rewrote install.json)', async () => {
    const w = await world(shell);
    expect((await install(w, rel1)).code).toBe(0);
    const file = path.join(pathsOf(w).base, 'install.json');
    const first = JSON.parse(read(file));
    const node = { ...first, autoUpdate: false, future: { a: [1, 2], b: 'x' }, later: 3 };
    await fsp.writeFile(file, `﻿${JSON.stringify(node, null, 2)}\n`);
    const r = await install(w, rel2);
    expect(r.code).toBe(0);
    const text = read(file);
    expect(text).toBe(`${JSON.stringify(JSON.parse(text), null, 2)}\n`);
    expect(JSON.parse(text)).toEqual({ ...node, desktopIcon: true });
    expect(r.stdout.includes(DESKTOP_TEXT.installUpdatesLine)).toBe(false);
  });

  it('--file installs from a downloaded archive (still checked), without a download', async () => {
    const w = await world(shell);
    const before = server.requests.length;
    const r = await install(w, rel1, ['--file', rel1.linux.file], { HALUGRAPH_DOWNLOAD_URL: undefined });
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(server.requests.length).toBe(before);
    expect(JSON.parse(read(path.join(pathsOf(w).base, 'install.json'))).source).toBe('https://halugraph.com');
    const bad = await world(shell);
    const other = await install(bad, rel1, [`--file=${rel2.linux.file}`]);
    expect(other.stderr).toBe(err(DESKTOP_TEXT.installChecksum));
    expect(other.code).toBe(1);
  });

  it('leaves a foreign ~/.local/bin/halugraph and says so; the summary has no command line', async () => {
    const w = await world(shell);
    const cmd = path.join(w.home, '.local', 'bin', 'halugraph');
    await fsp.mkdir(path.dirname(cmd), { recursive: true });
    await fsp.writeFile(cmd, '#!/bin/sh\necho npm link\n', { mode: 0o755 });
    const r = await install(w, rel1);
    expect(r.code).toBe(0);
    const B = pathsOf(w).base;
    expect(r.stderr).toBe(err(fillText(DESKTOP_TEXT.installOtherCommand, { B })));
    expect(read(cmd)).toBe('#!/bin/sh\necho npm link\n');
    expect(r.stdout).toBe(expectedOutput({ release: R1, base: B, command: null, entry: 'halugraph', icon: '~/Desktop/halugraph.desktop', rows: OK_ROWS('linux') }));
  });

  it('names the PATH line for the user’s shell when ~/.local/bin is not on the PATH', async () => {
    const cases: [string, string[] | undefined][] = [
      ['/bin/bash', HINT('~/.profile')],
      ['/usr/bin/zsh', HINT('~/.zprofile')],
      ['/bin/sh', HINT('~/.profile')],
      ['/usr/bin/fish', ['', '~/.local/bin is not on your PATH yet; to use the halugraph command, run:', '  fish_add_path ~/.local/bin']],
    ];
    for (const [sh, hint] of cases) {
      const w = await world(shell);
      const r = await install(w, rel1, [], { SHELL: sh });
      expect(r.stdout, sh).toBe(expectedOutput({ release: R1, base: pathsOf(w).base, command: '~/.local/bin/halugraph', entry: 'halugraph', icon: '~/Desktop/halugraph.desktop', hint, rows: OK_ROWS('linux') }));
    }
    const w = await world(shell);
    const r = await install(w, rel1, [], { PATH: `${path.join(w.home, '.local', 'bin')}/:${w.env.PATH}` });
    expect(r.stdout).not.toContain('is not on your PATH');
  });

  it('reports what is missing or too old with the links of this OS (§14.2), and still installs', async () => {
    const cases: { fakes: FakeOptions; rows: string[] }[] = [
      { fakes: { node: null, git: null, python: null, agents: [] }, rows: [row('node', 'linux', 'missing'), row('git', 'linux', 'missing'), row('python', 'linux', 'missing'), row('agent', 'linux', 'missing')] },
      { fakes: { node: '20.11.1', python: '3.6.9', agents: ['codex', 'opencode', 'claude'] }, rows: [row('node', 'linux', 'old', '20.11.1'), row('git', 'linux', 'ok', '2.44.0'), row('python', 'linux', 'old', '3.6.9'), row('agent', 'linux', 'ok', 'claude, codex, opencode')] },
    ];
    for (const c of cases) {
      const w = await world(shell, c.fakes);
      const r = await install(w, rel1);
      expect(r.code).toBe(0);
      const report = r.stdout.slice(r.stdout.indexOf(DESKTOP_TEXT.installNeedsHeading)).split('\n');
      expect(report.slice(1, 5)).toEqual(c.rows);
      expect(exists(path.join(pathsOf(w).base, 'node-path'))).toBe(false);
    }
    // HALUGRAPH_PYTHON first; a python that is too old is skipped for a newer one
    const w = await world(shell, { python: '3.7.1' });
    w.fake('python', `[ "$1" = -S ] || exit 2\nprintf 3.11.2\n`);
    const r = await install(w, rel1);
    expect(r.stdout).toContain(`${row('python', 'linux', 'ok', '3.11.2')}\n`);
    w.fake('mypy', `[ "$1" = -S ] || exit 2\nprintf 3.13.0\n`);
    const r2 = await install(w, rel1, [], { HALUGRAPH_PYTHON: 'mypy' });
    expect(r2.stdout).toContain(`${row('python', 'linux', 'ok', '3.13.0')}\n`);
  });

  it.skipIf(noFakeUname(shell))(noFakeUname(shell) ? 'inside WSL — skipped: busybox sh runs its own uname, so a fake cannot stand in (root and other systems too)' : 'inside WSL it points to the Windows installer and goes on', async () => {
    const w = await world(shell, { unameRelease: '5.15.167.4-microsoft-standard-WSL2' });
    const r = await install(w, rel1);
    expect(r.stderr).toBe(err(fillText(DESKTOP_TEXT.installWsl, { P: 'https://halugraph.com' })));
    expect(r.code).toBe(0);
  });

  it.each([
    ['spaces and quotes', "ada 'lovelace' \"x\""],
    ['$ and backticks', 'a $HOME `id` $(id) b'],
    ['backslashes', 'back\\slash \\\\'],
    ['unicode', 'ünïcödé 日本 🎉'],
    ['placeholders and globs', '@@B@@ * ? [a] ~ -x'],
  ])('a home folder with %s: every file rendered as Node renders it, and the command runs', async (_what, homeName) => {
    const w = await world(shell, {}, { homeName });
    const r = await install(w, rel1);
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    const p = pathsOf(w);
    expect(p.base.startsWith(w.home)).toBe(true);
    const values = installTimeValues(p.base, p.home);
    expect(read(path.join(p.base, 'halugraph'))).toBe(renderTemplate(buildRender(read(LAUNCHER)), values));
    expect(read(path.join(p.base, 'uninstall.sh'))).toBe(renderTemplate(buildRender(read(UNINSTALL_SH)), values));
    expect(read(p.desktopEntry!)).toBe(renderTemplate(buildRender(read(DESKTOP_IN)), values));
    expect(JSON.parse(read(path.join(p.base, 'install.json'))).home).toBe(p.home);
    expect(read(path.join(p.base, 'node-path'))).toBe(`${path.join(w.bin, 'node')}\n`);
    const v = await runProgram(p.command!, ['--version'], { env: w.env });
    expect(v.stdout).toBe(`${R1}\n`);
  });

  it.each([
    ['a control character', 'line\nbreak'],
    ['a % (S-SEC-6: GLib would never find the program; the entry would not show)', 'back\\slash %f %% 100%'],
  ])('a home folder with %s: no app entry (a line says why); the command still works', async (_what, homeName) => {
    const w = await world(shell, {}, { homeName });
    const r = await install(w, rel1);
    expect(r.stderr).toBe(err("no app entry: the install folder's path holds a control character or a %"));
    expect(r.code).toBe(0);
    const p = pathsOf(w);
    expect(exists(p.desktopEntry!)).toBe(false);
    expect(read(path.join(p.base, 'halugraph'))).toBe(renderTemplate(buildRender(read(LAUNCHER)), { B: shQuote(p.base), H: shQuote(p.home) }));
    const json = JSON.parse(read(path.join(p.base, 'install.json')));
    expect(json.home).toBe(p.home);
    expect(json.created).toContain(p.base);
    expect((await runProgram(p.command!, ['--version'], { env: w.env })).stdout).toBe(`${R1}\n`);
  });

  it('XDG_DATA_HOME (absolute) and HALUGRAPH_HOME are honoured; a relative XDG_DATA_HOME is ignored', async () => {
    const w = await world(shell);
    const xdg = path.join(w.home, 'my data/');
    const hh = path.join(w.home, 'hlg home');
    const r = await install(w, rel1, [], { XDG_DATA_HOME: xdg, HALUGRAPH_HOME: hh });
    expect(r.code).toBe(0);
    const p = pathsOf(w, 'linux', { XDG_DATA_HOME: xdg, HALUGRAPH_HOME: hh });
    expect(p.base).toBe(path.join(w.home, 'my data', 'halugraph'));
    expect(read(path.join(p.base, 'current'))).toBe(`${R1}\n`);
    expect(exists(path.join(w.home, 'my data', 'applications', 'halugraph.desktop'))).toBe(true);
    expect(JSON.parse(read(path.join(p.base, 'install.json'))).home).toBe(hh);
    const w2 = await world(shell);
    expect((await install(w2, rel1, [], { XDG_DATA_HOME: 'relative/data' })).code).toBe(0);
    expect(exists(path.join(w2.home, '.local', 'share', 'halugraph', 'current'))).toBe(true);
    const w3 = await world(shell);
    const bad = await install(w3, rel1, [], { HALUGRAPH_HOME: 'relative' });
    expect(bad.stderr).toBe(err('HALUGRAPH_HOME must be an absolute folder — nothing was installed'));
    expect(bad.code).toBe(1);
  });

  it('a download cut off anywhere runs nothing', async () => {
    const w = await world(shell);
    const skip = [w.rec, path.join(w.dir, 'srv')];
    const before = snapshot(w.dir, skip);
    const text = rel1.installSh;
    const cuts = [100, 2000, Math.floor(text.length / 2), text.lastIndexOf('main "$@"'), text.length - 3];
    for (const cut of cuts) {
      const r = await runSh(w, putInstallSh(w, text.slice(0, cut), 'cut.sh'), [], { env: { HALUGRAPH_DOWNLOAD_URL: server.origin } });
      expect(r.stdout, String(cut)).toBe('');
      expect(snapshot(w.dir, skip), String(cut)).toEqual(before);
    }
  });

  it('--help, and an unknown option', async () => {
    const w = await world(shell);
    const before = snapshot(w.home);
    const help = await install(w, rel1, ['--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('--uninstall');
    expect(help.stdout).toContain(R1);
    const bad = await install(w, rel1, ['--frobnicate']);
    expect(bad.stderr).toBe(err('unknown option --frobnicate (see --help)'));
    expect(bad.code).toBe(1);
    expect(snapshot(w.home)).toEqual(before);
  });
});

describe.each(SHELLS.filter((s) => !noFakeUname(s)))('install.sh on macOS (faked uname) under $name', (shell) => {
  const MAC: FakeOptions = { uname: 'Darwin', unameRelease: '24.6.0', xcodeSelect: 0 };

  it('installs into ~/Library/Application Support with ~/Applications/halugraph.app (written once) and lsregister', async () => {
    const w = await world(shell, MAC, { desktop: false });
    w.drop('sha256sum');
    const homeBefore = snapshot(w.home);
    const r = await install(w, rel1);
    expect(r.stderr).toBe(err(DESKTOP_TEXT.installMacosPreview));
    expect(r.code).toBe(0);
    const p = pathsOf(w, 'macos');
    expect(p.base).toBe(path.join(w.home, 'Library', 'Application Support', 'halugraph'));
    expect(read(path.join(p.base, 'versions', R1, 'desktop', 'release.json'))).toContain(R1);
    expect(server.requests).toContain(`/_/dl/${rel1.macos.sha256.slice(0, 16)}/${rel1.macos.name}`);
    const values = installTimeValues(p.base, p.home);
    expect(read(path.join(p.base, 'halugraph'))).toBe(renderTemplate(buildRender(read(LAUNCHER)), values));
    const app = p.appBundle!;
    expect(snapshot(app)).toEqual({
      Contents: `dir ${DIR_MODE}`,
      'Contents/Info.plist': expect.stringMatching(/^file 644 /),
      'Contents/MacOS': `dir ${DIR_MODE}`,
      'Contents/MacOS/halugraph': expect.stringMatching(/^file 755 /),
      'Contents/Resources': `dir ${DIR_MODE}`,
      'Contents/Resources/halugraph.icns': expect.stringMatching(/^file 644 /),
    });
    expect(read(path.join(app, 'Contents', 'MacOS', 'halugraph'))).toBe(renderTemplate(buildRender(read(APP_SH_IN)), values));
    expect(read(path.join(app, 'Contents', 'MacOS', 'halugraph'))).toContain("/Library/Application Support/halugraph'/halugraph --desktop\n");
    expect(w.records('lsregister')).toEqual([`-f ${app}`]);
    expect(exists(path.join(w.home, '.local', 'share'))).toBe(false);
    const json = JSON.parse(read(path.join(p.base, 'install.json')));
    const made = newDirs(w.home, homeBefore, snapshot(w.home)).filter((d) => !d.startsWith(`${p.base}/`) && !d.startsWith(`${app}`));
    expect([...json.created].sort()).toEqual([...made, p.home, p.desktopDir, p.logsDir].sort());
    expect(json.created).toContain(path.join(w.home, 'Library', 'Application Support'));
    expect(r.stdout).toBe(
      expectedOutput({ release: R1, base: p.base, command: '~/.local/bin/halugraph', entry: '~/Applications/halugraph.app', hint: HINT('~/.bash_profile'), rows: OK_ROWS('macos') }),
    );
    // without the preview label (MACOS_PREVIEW false), nothing is said about it
    const w2 = await world(shell, MAC, { desktop: false });
    const final = renderInstallShStub({ release: R1, linux: rel1.linux, macos: rel1.macos, macosPreview: false });
    const r2 = await runSh(w2, putInstallSh(w2, final), [], { env: { HALUGRAPH_DOWNLOAD_URL: server.origin } });
    expect(r2.stderr).toBe('');
    expect(r2.code).toBe(0);
    // again: the bundle's bytes are the same, so it is not written and lsregister does not run again
    const appBefore = fs.statSync(path.join(app, 'Contents', 'MacOS', 'halugraph')).mtimeMs;
    expect((await install(w, rel1)).code).toBe(0);
    expect(w.records('lsregister')).toEqual([`-f ${app}`]);
    expect(fs.statSync(path.join(app, 'Contents', 'MacOS', 'halugraph')).mtimeMs).toBe(appBefore);
  });

  it.skipIf(!fs.existsSync('/usr/bin/git'))(
    fs.existsSync('/usr/bin/git') ? 'guards /usr/bin/git and /usr/bin/python3 with xcode-select -p' : 'xcode-select guard — skipped: this machine has no /usr/bin/git',
    async () => {
      for (const clt of [2, 0]) {
        const w = await world(shell, { ...MAC, xcodeSelect: clt, git: null, python: null });
        const r = await install(w, rel1, [], { PATH: `${w.bin}:${w.sys}:/usr/bin` });
        expect(r.code).toBe(0);
        const rows = r.stdout.slice(r.stdout.indexOf(DESKTOP_TEXT.installNeedsHeading)).split('\n');
        if (clt !== 0) {
          expect(rows[2]).toBe(row('git', 'macos', 'missing'));
          expect(rows[3]).toBe(row('python', 'macos', 'missing'));
        } else {
          expect(rows[2]).toMatch(/^ {2}ok {7}Git {22}\d+\.\d+/);
          if (fs.existsSync('/usr/bin/python3') && PYTHON3) expect(rows[3]).toMatch(/^ {2}ok {7}Python 3\.8 or newer {6}3\.\d+/);
        }
        expect(w.records('xcode-select').length).toBeGreaterThan(0);
      }
    },
  );
});

if (SHELLS.some(noFakeUname)) {
  describe.skip('install.sh on macOS (faked uname) under busybox — skipped: busybox sh runs its own uname applet, so a fake cannot stand in', () => {
    it('the macOS install', () => {});
  });
}

describe('install.sh rendering', () => {
  it('needs every value (a missing one is named)', () => {
    expect(() => renderInstallShStub({ release: R1, linux: rel1.linux, macos: rel1.macos }, '@@RELEASE@@ @@NOPE@@')).toThrow('@@NOPE@@');
  });
});
