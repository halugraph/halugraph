/**
 * The CLI's desktop commands (spec §5.1, §14.2, §14.7): `check`, `update`, `uninstall` (in a checkout: the message,
 * exit 1; in an installed copy: the update module, the install's own uninstaller), and `stop --all [--app-under]`
 * against fake live instances. The other packages' functions are injected (`DesktopHooks`).
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { DependencyReport } from '../../shared/api';
import { DESKTOP_TEXT, DOWNLOAD_ORIGIN, fillText } from '../../shared/desktop';
import { HALUGRAPH_VERSION } from '../../shared/version';
import type { InstanceInfo } from '../instance';
import { removeTree } from '../testSpawn';
import { appRelease, runCheck, runStopAll, runUninstall, runUpdateCommand, stopInstance, uninstallCommand, type CommandDeps } from './commands';
import type { DesktopHooks } from './hooks';

const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
const servers: http.Server[] = [];
afterAll(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
});

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) }, out, err };
}

const report: DependencyReport = { rows: [], ok: true, os: 'linux', checkedAt: '2026-10-03T00:00:00.000Z' };

function hooks(over: Partial<DesktopHooks> = {}): DesktopHooks & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    runUpdate: async (o, io) => (calls.push(`update ${o.mode} ${o.appDir}`), io.out('halugraph: up to date (R)'), 0),
    maybeStartBackgroundUpdate: async () => (calls.push('bg'), false),
    dependencyReport: async () => (calls.push('report'), report),
    formatReport: (_r, info) => (calls.push(`format ${JSON.stringify(info)}`), 'line 1\nline 2\n'),
    startStartPage: async () => {
      throw new Error('not here');
    },
    ...over,
  };
}

/** A fake installed copy: `<B>/versions/<R>` with release.json, `current`, `install.json`. */
async function installed(o: { autoUpdate?: boolean } = {}): Promise<{ base: string; app: string }> {
  const base = path.join(await tmp('hlg cmd B ü-'), 'halugraph');
  const app = path.join(base, 'versions', '0.1.0-1a4dd61');
  await fsp.mkdir(path.join(app, 'desktop'), { recursive: true });
  await fsp.writeFile(path.join(app, 'desktop', 'release.json'), JSON.stringify({ release: '0.1.0-1a4dd61', seq: 5, channel: 'release' }));
  await fsp.writeFile(path.join(base, 'current'), '0.1.0-1a4dd61\n');
  await fsp.writeFile(path.join(base, 'install.json'), JSON.stringify({ schema: 1, source: DOWNLOAD_ORIGIN, autoUpdate: o.autoUpdate ?? true, installer: 'install.sh', home: '/h/.halugraph', desktopIcon: true }));
  return { base, app };
}

async function checkout(): Promise<string> {
  return tmp('hlg-cmd-checkout-');
}

function deps(over: Partial<CommandDeps> & { hooks: DesktopHooks; appDir: string }): CommandDeps {
  return { platform: 'linux', env: {}, now: () => 0, ...over };
}

describe('appRelease', () => {
  it('desktop/release.json, else dist/build-info.json, else <version>-dev', async () => {
    const { app } = await installed();
    expect(await appRelease(app)).toBe('0.1.0-1a4dd61');
    const c = await checkout();
    expect(await appRelease(c)).toBe(`${HALUGRAPH_VERSION}-dev`);
    await fsp.mkdir(path.join(c, 'dist'));
    await fsp.writeFile(path.join(c, 'dist', 'build-info.json'), JSON.stringify({ version: '0.2.0', commit: 'abcdef1', dirty: true }));
    expect(await appRelease(c)).toBe('0.2.0-abcdef1');
  });
});

describe('halugraph check', () => {
  it('prints formatReport for a checkout (install: null) and exits 0 when every required row is ok', async () => {
    const h = hooks();
    const c = capture();
    const app = await checkout();
    expect(await runCheck(false, c.io, deps({ hooks: h, appDir: app }))).toBe(0);
    expect(c.out).toEqual(['line 1\nline 2']);
    expect(h.calls).toEqual(['report', `format ${JSON.stringify({ release: `${HALUGRAPH_VERSION}-dev`, appDir: app, install: null })}`]);
  });

  it('an installed copy: its release, <B> and autoUpdate; --json prints the report; a missing required row → exit 1', async () => {
    const { base, app } = await installed({ autoUpdate: false });
    const h = hooks({ dependencyReport: async () => ({ ...report, ok: false }) });
    const c = capture();
    expect(await runCheck(false, c.io, deps({ hooks: h, appDir: app }))).toBe(1);
    expect(h.calls).toEqual([`format ${JSON.stringify({ release: '0.1.0-1a4dd61', appDir: app, install: { base, autoUpdate: false } })}`]);
    const j = capture();
    expect(await runCheck(true, j.io, deps({ hooks: hooks(), appDir: app }))).toBe(0);
    expect(JSON.parse(j.out.join('\n'))).toEqual(report);
    // --json keeps the exit rule: a missing required row → exit 1 (the report printed all the same)
    const k = capture();
    expect(await runCheck(true, k.io, deps({ hooks: hooks({ dependencyReport: async () => ({ ...report, ok: false }) }), appDir: app }))).toBe(1);
    expect(JSON.parse(k.out.join('\n'))).toEqual({ ...report, ok: false });
  });

  it('a failing report → the error, exit 1', async () => {
    const c = capture();
    expect(await runCheck(false, c.io, deps({ hooks: hooks({ dependencyReport: async () => Promise.reject(new Error('boom')) }), appDir: await checkout() }))).toBe(1);
    expect(c.err.join('\n')).toMatch(/boom/);
  });
});

describe('halugraph update', () => {
  it('outside an installed copy: notInstalledUpdate, exit 1, the updater never called', async () => {
    const h = hooks();
    const c = capture();
    expect(await runUpdateCommand('now', c.io, deps({ hooks: h, appDir: await checkout() }))).toBe(1);
    expect(c.err).toEqual([fillText(DESKTOP_TEXT.notInstalledUpdate, { P: DOWNLOAD_ORIGIN })]);
    expect(h.calls).toEqual([]);
  });

  it('in an installed copy: runUpdate with the mode and the app folder; its exit code', async () => {
    const { app } = await installed();
    for (const mode of ['now', 'on', 'off', 'auto'] as const) {
      const h = hooks({ runUpdate: async (o) => (h.calls.push(`update ${o.mode}`), mode === 'now' ? 1 : 0) });
      const c = capture();
      expect(await runUpdateCommand(mode, c.io, deps({ hooks: h, appDir: app }))).toBe(mode === 'now' ? 1 : 0);
      expect(h.calls).toEqual([`update ${mode}`]);
    }
  });
});

describe('halugraph uninstall', () => {
  it('outside an installed copy: notInstalledUninstall, exit 1', async () => {
    const c = capture();
    expect(await runUninstall(false, c.io, deps({ hooks: hooks(), appDir: await checkout() }))).toBe(1);
    expect(c.err).toEqual([DESKTOP_TEXT.notInstalledUninstall]);
  });

  it('the install\'s uninstaller: POSIX sh <B>/uninstall.sh [--yes]; Windows <B>\\uninstall.exe [/S]', () => {
    expect(uninstallCommand('/h/.local/share/halugraph', false, 'linux')).toEqual({ command: 'sh', args: ['/h/.local/share/halugraph/uninstall.sh'] });
    expect(uninstallCommand('/h/.local/share/halugraph', true, 'darwin')).toEqual({ command: 'sh', args: ['/h/.local/share/halugraph/uninstall.sh', '--yes'] });
    expect(uninstallCommand('C:\\Users\\Ada\\AppData\\Local\\Programs\\halugraph', true, 'win32')).toEqual({ command: 'C:\\Users\\Ada\\AppData\\Local\\Programs\\halugraph\\uninstall.exe', args: ['/S'] });
    expect(uninstallCommand('C:\\B', false, 'win32')).toEqual({ command: 'C:\\B\\uninstall.exe', args: [] });
  });

  it('POSIX: runs the real uninstall.sh with inherited stdio and returns its exit code', async () => {
    if (process.platform === 'win32') return; // the sh form needs sh (Windows: the .exe form, tested as a command above)
    const { base, app } = await installed();
    const marker = path.join(base, 'ran');
    await fsp.writeFile(path.join(base, 'uninstall.sh'), `printf '%s\\n' "$@" > '${marker}'\nexit 7\n`);
    const c = capture();
    expect(await runUninstall(true, c.io, deps({ hooks: hooks(), appDir: app, platform: process.platform }))).toBe(7);
    expect(fs.readFileSync(marker, 'utf8')).toBe('--yes\n');
  });

  it('Windows, inside halugraph\'s own terminal: uninstallInTerminal, exit 1, nothing run', async () => {
    const { app } = await installed();
    const ran: string[] = [];
    const c = capture();
    const spawn = (cmd: string) => (ran.push(cmd), Promise.resolve(0));
    expect(await runUninstall(true, c.io, deps({ hooks: hooks(), appDir: app, platform: 'win32', env: { TERM_PROGRAM: 'halugraph' }, runUninstaller: spawn }))).toBe(1);
    expect(c.err).toEqual([DESKTOP_TEXT.uninstallInTerminal]);
    expect(ran).toEqual([]);
    expect(await runUninstall(true, capture().io, deps({ hooks: hooks(), appDir: app, platform: 'win32', env: {}, runUninstaller: spawn }))).toBe(0);
    expect(ran).toHaveLength(1);
  });

  it('Windows, --yes: says the removal goes on in the background (uninstallBackground), then runs uninstall.exe /S; without --yes nothing is said (C-F9)', async () => {
    const { app } = await installed();
    const spawn = () => Promise.resolve(0);
    const c = capture();
    expect(await runUninstall(true, c.io, deps({ hooks: hooks(), appDir: app, platform: 'win32', env: {}, runUninstaller: spawn }))).toBe(0);
    expect(c.out).toEqual([DESKTOP_TEXT.uninstallBackground]);
    const ask = capture();
    expect(await runUninstall(false, ask.io, deps({ hooks: hooks(), appDir: app, platform: 'win32', env: {}, runUninstaller: spawn }))).toBe(0);
    expect(ask.out).toEqual([]);
    const posix = capture();
    expect(await runUninstall(true, posix.io, deps({ hooks: hooks(), appDir: app, platform: 'linux', env: {}, runUninstaller: spawn }))).toBe(0);
    expect(posix.out).toEqual([]);
  });

  it('an uninstaller that cannot run → its error, exit 1', async () => {
    const { app } = await installed();
    const c = capture();
    expect(await runUninstall(false, c.io, deps({ hooks: hooks(), appDir: app, runUninstaller: () => Promise.reject(new Error('ENOENT')) }))).toBe(1);
    expect(c.err.join('\n')).toMatch(/ENOENT/);
  });
});

describe('halugraph stop --all [--app-under <dir>]', () => {
  const inst = (root: string, app?: string, pid = 100): InstanceInfo => ({ pid, root, url: `http://127.0.0.1:1/${root}`, host: '127.0.0.1', port: 1, previewPort: 2, socket: null, version: '0.1.0', startedAt: '', ...(app ? { app } : {}) });

  it('nothing running → stopAllNothing, exit 0', async () => {
    const c = capture();
    expect(await runStopAll(undefined, c.io, { list: async () => [], stop: async () => 'stopped', platform: 'linux' })).toBe(0);
    expect(c.out).toEqual([DESKTOP_TEXT.stopAllNothing]);
  });

  it('every one in parallel, one line each in root order; a failure → exit 1', async () => {
    const order: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const c = capture();
    const run = runStopAll(undefined, c.io, {
      list: async () => [inst('/b', undefined, 2), inst('/a', undefined, 1), inst('/c', undefined, 3)],
      stop: async (i) => {
        order.push(`begin ${i.root}`);
        await gate;
        return i.root === '/c' ? 'timeout' : 'stopped';
      },
      platform: 'linux',
    });
    for (let k = 0; k < 20 && order.length < 3; k++) await new Promise((r) => setImmediate(r));
    expect(order).toHaveLength(3); // all begun before any finished: in parallel
    release();
    expect(await run).toBe(1);
    expect(c.out).toEqual(['halugraph: stopped /a (pid 1)', 'halugraph: stopped /b (pid 2)']);
    expect(c.err).toEqual(['halugraph: /c did not stop within 5 s (pid 3)']);
  });

  it('--app-under: stops only those inside (canonical), names the others — those without app included', async () => {
    const base = await tmp('hlg-cmd-under-');
    const b = path.join(base, 'B');
    await fsp.mkdir(path.join(b, 'versions', 'R'), { recursive: true });
    await fsp.symlink(b, path.join(base, 'link'));
    const stopped: string[] = [];
    const c = capture();
    const code = await runStopAll(path.join(base, 'link'), c.io, {
      list: async () => [inst('/p1', path.join(b, 'versions', 'R'), 11), inst('/p2', path.join(base, 'B-other'), 12), inst('/p3', undefined, 13)],
      stop: async (i) => (stopped.push(i.root), 'stopped'),
      platform: 'linux',
    });
    expect(code).toBe(0);
    expect(stopped).toEqual(['/p1']);
    expect(c.out).toEqual([
      'halugraph: stopped /p1 (pid 11)',
      fillText(DESKTOP_TEXT.stopAllLeft, { root: '/p2', pid: 12, dir: b }),
      fillText(DESKTOP_TEXT.stopAllLeft, { root: '/p3', pid: 13, dir: b }),
    ]);
  });

  it('--app-under with nothing inside: stopAllNothing, then the ones left running', async () => {
    const c = capture();
    expect(await runStopAll('/opt/B', c.io, { list: async () => [inst('/p', '/elsewhere', 5)], stop: async () => 'stopped', platform: 'linux' })).toBe(0);
    expect(c.out).toEqual([DESKTOP_TEXT.stopAllNothing, fillText(DESKTOP_TEXT.stopAllLeft, { root: '/p', pid: 5, dir: '/opt/B' })]);
  });
});

describe('stopInstance', () => {
  it('POST /api/shutdown, then waits for the pid / instance.json to go; unreachable → its reason', async () => {
    const root = await tmp('hlg-cmd-stop-');
    await fsp.mkdir(path.join(root, 'util'));
    await fsp.writeFile(path.join(root, 'util', 'instance.json'), '{}');
    let posted = false;
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/shutdown') {
        posted = true;
        fs.rmSync(path.join(root, 'util', 'instance.json'));
      }
      res.end('{"ok":true}');
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    expect(await stopInstance({ pid: process.pid, root, url, host: '', port: 0, previewPort: null, socket: null, version: '', startedAt: '' })).toBe('stopped');
    expect(posted).toBe(true);
    expect(await stopInstance({ pid: process.pid, root, url: 'http://127.0.0.1:1/', host: '', port: 0, previewPort: null, socket: null, version: '', startedAt: '' })).toMatch(/^unreachable: /);
  });
});
