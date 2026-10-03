/**
 * The POSIX launcher `<B>/halugraph` (spec §14.4; installers WP7) under dash, bash and busybox sh: the Node search
 * order (fake nodes of versions 20 and 22 in each place), `--desktop` (`--detach`, the home folder, the day's log, and
 * the launcher returning before the server ends — by order: the fake waits on a file the test writes after the
 * launcher exited), plain runs, `uninstall` without Node, no Node (the message, the dialogs; the real zenity under
 * Xvfb when present), the fallback to the newest complete version, a damaged install.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DESKTOP_TEXT, desktopLogName, fillText, renderTemplate, shQuote } from '../src/shared/desktop';
import {
  LAUNCHER,
  R1,
  R2,
  SHELLS,
  XVFB_RUN,
  ZENITY,
  buildRender,
  fakeNodeScript,
  fakeRuns,
  makePayload,
  makeWorld,
  runProgram,
  until,
  type FakeOptions,
  type ShellKind,
  type World,
} from './posixTestKit';
import { runInGroup, stopAllXvfb, withXvfb, xvfbLeftovers } from '../src/server/desktop/xvfbTestKit';

const worlds: World[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.dispose();
});

interface Layout {
  w: World;
  B: string;
  H: string;
  launcher: string;
}

/** An install folder made by hand: versions/<R> (a payload), current, the rendered launcher. */
async function layout(shell: ShellKind, fakes: FakeOptions = {}, releases: string[] = [R1], current: string = releases[releases.length - 1]): Promise<Layout> {
  const w = await makeWorld(shell, fakes);
  worlds.push(w);
  const B = path.join(w.home, '.local', 'share', 'halugraph');
  const H = path.join(w.home, '.halugraph');
  for (const r of releases) await makePayload(path.join(B, 'versions', r), { os: 'linux', release: r });
  await fsp.writeFile(path.join(B, 'current'), `${current}\n`);
  const launcher = path.join(B, 'halugraph');
  await fsp.writeFile(launcher, renderTemplate(buildRender(fs.readFileSync(LAUNCHER, 'utf8')), { B: shQuote(B), H: shQuote(H) }), { mode: 0o755 });
  return { w, B, H, launcher };
}

const run = (l: Layout, args: string[], env: Record<string, string | undefined> = {}, cwd?: string) => {
  const all: Record<string, string> = { ...l.w.env };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete all[k];
  else all[k] = v;
  return runProgram(l.launcher, args, { env: all, cwd: cwd ?? l.w.dir });
};

const SYSTEM_NODES = ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'].filter((p) => fs.existsSync(p));
const blockedBy = SYSTEM_NODES.length > 0 ? ` — skipped: this machine has ${SYSTEM_NODES.join(', ')}, which the search would find first` : '';

/** Puts a fake node at `p` (version, label for node-used.log). */
async function putNode(p: string, version: string, label: string): Promise<void> {
  await fsp.mkdir(path.dirname(p), { recursive: true });
  await fsp.writeFile(p, fakeNodeScript(version, label), { mode: 0o755 });
}

describe.each(SHELLS)('the launcher under $name', (shell) => {
  it.skipIf(SYSTEM_NODES.length > 0)(`finds Node 22 or newer in the order of spec §14.4, skipping older ones${blockedBy}`, async () => {
    // the places a test can fake, in their order (/opt/homebrew, /usr/local and /usr/bin are checked by text)
    const places = (w: World, B: string): [string, (v: string, label: string) => Promise<Record<string, string>>][] => [
      ['HALUGRAPH_NODE', async (v, label) => (await putNode(path.join(w.dir, 'env node', 'node'), v, label), { HALUGRAPH_NODE: path.join(w.dir, 'env node', 'node') })],
      ['PATH', async (v, label) => (await putNode(path.join(w.bin, 'node'), v, label), {})],
      ['node-path', async (v, label) => (await putNode(path.join(w.dir, 'recorded', 'node'), v, label), await fsp.writeFile(path.join(B, 'node-path'), `${path.join(w.dir, 'recorded', 'node')}\n`), {})],
      ['volta', async (v, label) => (await putNode(path.join(w.home, '.volta', 'bin', 'node'), v, label), {})],
      ['nvm', async (v, label) => {
        await putNode(path.join(w.home, '.nvm', 'versions', 'node', 'v9.0.0', 'bin', 'node'), '9.0.0', 'nvm-low');
        await putNode(path.join(w.home, '.nvm', 'versions', 'node', `v${v}`, 'bin', 'node'), v, label);
        await putNode(path.join(w.home, '.nvm', 'versions', 'node', 'v1.99.0', 'bin', 'node'), '1.99.0', 'nvm-older');
        return {};
      }],
      ['fnm', async (v, label) => (await putNode(path.join(w.home, '.local', 'share', 'fnm', 'aliases', 'default', 'bin', 'node'), v, label), {})],
      ['asdf', async (v, label) => (await putNode(path.join(w.home, '.asdf', 'shims', 'node'), v, label), {})],
      ['~/.local/bin', async (v, label) => (await putNode(path.join(w.home, '.local', 'bin', 'node'), v, label), {})],
    ];
    const count = 8;
    for (let i = 0; i < count; i++) {
      const l = await layout(shell, { node: null });
      let env: Record<string, string> = {};
      const list = places(l.w, l.B);
      // every place before i has Node 20 (skipped), i and every place after it Node 22
      for (let j = 0; j < count; j++) env = { ...env, ...(await list[j][1](j < i ? '20.11.1' : j === 4 ? '22.10.0' : '22.20.0', list[j][0])) };
      const r = await run(l, ['--version'], env);
      expect(r.stdout, list[i][0]).toBe(`${R1}\n`);
      expect(l.w.records('node-used'), list[i][0]).toEqual([list[i][0]]);
    }
  });

  it('picks the highest nvm version (numerically)', async () => {
    const l = await layout(shell, { node: null });
    for (const v of ['22.9.0', '22.10.0', '20.19.0', '22.2.1']) await putNode(path.join(l.w.home, '.nvm', 'versions', 'node', `v${v}`, 'bin', 'node'), v, v);
    const r = await run(l, ['--version']);
    expect(r.code).toBe(0);
    expect(l.w.records('node-used')).toEqual(['22.10.0']);
  });

  it('--desktop: --detach, the home folder, the launcher’s path, the day’s log — and it returns before the server ends', async () => {
    const l = await layout(shell);
    const go = path.join(l.w.dir, 'go');
    const day = [desktopLogName(new Date())];
    const r = await run(l, ['--desktop', '/some folder'], { HLG_WAIT_FOR: go, HLG_WAIT_CAP_MS: '20000' });
    day.push(desktopLogName(new Date()));
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    // the launcher (its exec'd node) has exited; the detached server has started and is still waiting for `go`
    await until(() => fakeRuns(l.w).length >= 2);
    const [first, server] = fakeRuns(l.w);
    expect(first.argv).toEqual(['--desktop', '--detach', '/some folder']);
    expect(first.cwd).toBe(l.w.home);
    expect(first.launcher).toBe(path.join(l.B, 'halugraph'));
    expect(first.app).toBe(path.join(l.B, 'versions', R1));
    expect(server.argv).toEqual(['--desktop', '/some folder']);
    expect(server.sid).not.toBe(first.sid);
    expect(fakeRuns(l.w).some((x) => x.phase === 'end')).toBe(false);
    await fsp.writeFile(go, '');
    await until(() => fakeRuns(l.w).some((x) => x.phase === 'end'));
    const logs = fs.readdirSync(path.join(l.H, 'desktop', 'logs'));
    expect(logs.length).toBe(1);
    expect(day).toContain(logs[0]);
    await until(() => fs.readFileSync(path.join(l.H, 'desktop', 'logs', logs[0]), 'utf8').includes('fake halugraph --desktop /some folder\n'));
  });

  it('--desktop still starts when the log folder cannot be written (the output goes nowhere)', async () => {
    const l = await layout(shell);
    await fsp.mkdir(path.join(l.H, 'desktop'), { recursive: true });
    await fsp.writeFile(path.join(l.H, 'desktop', 'logs'), 'a file');
    const r = await run(l, ['--desktop', '/p']);
    expect(r.stdout + r.stderr).toBe('');
    expect(r.code).toBe(0);
    await until(() => fakeRuns(l.w).some((x) => x.phase === 'end'));
    expect(fakeRuns(l.w)[0].argv).toEqual(['--desktop', '--detach', '/p']);
  });

  it('without --desktop: the arguments as given, the working folder kept, the exit code passed through', async () => {
    const l = await layout(shell);
    const cwd = path.join(l.w.dir, 'work dir');
    await fsp.mkdir(cwd);
    const r = await run(l, ['stop', '--all', '$HOME', "it's"], { HLG_EXIT_CODE: '7' }, cwd);
    expect(r.code).toBe(7);
    expect(r.stdout).toBe("fake halugraph stop --all $HOME it's\n");
    const [one] = fakeRuns(l.w);
    expect(one.argv).toEqual(['stop', '--all', '$HOME', "it's"]);
    expect(one.cwd).toBe(cwd);
    expect(one.launcher).toBeNull();
  });

  it('uninstall hands over to <B>/uninstall.sh with its arguments, without Node', async () => {
    const l = await layout(shell, { node: null });
    await fsp.writeFile(path.join(l.B, 'uninstall.sh'), 'printf "%s|" "$@" > "$HLG_REC/uninstall.args"\nexit 4\n');
    const r = await run(l, ['uninstall', '--yes', 'a b']);
    expect(r.code).toBe(4);
    expect(fs.readFileSync(path.join(l.w.rec, 'uninstall.args'), 'utf8')).toBe('--yes|a b|');
  });

  it('uses the newest complete version when current names none; a damaged install says so (exit 2)', async () => {
    const l = await layout(shell, {}, [R1, R2], 'gone');
    await fsp.utimes(path.join(l.B, 'versions', R1), new Date(2030, 1, 1), new Date(2030, 1, 1));
    await fsp.utimes(path.join(l.B, 'versions', R2), new Date(2020, 1, 1), new Date(2020, 1, 1));
    expect((await run(l, ['--version'])).stdout).toBe(`${R1}\n`);
    await fsp.writeFile(path.join(l.B, 'current'), '../../evil\n');
    expect((await run(l, ['--version'])).stdout).toBe(`${R1}\n`);
    await fsp.writeFile(path.join(l.B, 'current'), `${R2}\n`);
    expect((await run(l, ['--version'])).stdout).toBe(`${R2}\n`);
    for (const r of [R1, R2]) await fsp.rm(path.join(l.B, 'versions', r, 'dist', 'server', 'cli.mjs'));
    const d = await run(l, ['--version']);
    expect(d.stderr).toBe(`halugraph: ${fillText(DESKTOP_TEXT.installDamaged, { P: 'https://halugraph.com' })}\n`);
    expect(d.code).toBe(2);
  });

  it.skipIf(SYSTEM_NODES.length > 0)(`no Node: the message on stderr; with --desktop the log and a dialog with the nodejs.org button${blockedBy}`, async () => {
    const l = await layout(shell, { node: null });
    await putNode(path.join(l.w.home, '.local', 'bin', 'node'), '20.11.1', 'old');
    const cli = await run(l, ['--version']);
    expect(cli.stderr).toBe(`${DESKTOP_TEXT.nodeNeededCli}\n`);
    expect(cli.code).toBe(1);
    const logOf = () => fs.readFileSync(path.join(l.H, 'desktop', 'logs', fs.readdirSync(path.join(l.H, 'desktop', 'logs'))[0]), 'utf8');

    // no dialog program: only the log
    const quiet = await run(l, ['--desktop'], { DISPLAY: ':99' });
    expect(quiet.code).toBe(1);
    expect(quiet.stdout + quiet.stderr).toBe('');
    expect(logOf()).toBe(`${DESKTOP_TEXT.nodeNeededCli}\n`);

    // zenity (a display is reachable): the link button opens nodejs.org
    l.w.fake('zenity', `printf '%s\\n' "$@" > "$HLG_REC/zenity.args"\nprintf '%s\\n' ${shQuote(DESKTOP_TEXT.nodeLink)}\nexit 1\n`);
    expect((await run(l, ['--desktop'], { DISPLAY: ':99' })).code).toBe(1);
    expect(fs.readFileSync(path.join(l.w.rec, 'zenity.args'), 'utf8')).toBe(
      ['--error', '--no-markup', `--title=${DESKTOP_TEXT.nodeMissingTitle}`, `--text=${DESKTOP_TEXT.nodeMissingText}`, `--extra-button=${DESKTOP_TEXT.nodeLink}`, ''].join('\n'),
    );
    expect(l.w.records('xdg-open')).toEqual(['https://nodejs.org/en/download']);
    // no display: zenity is not started (it could wait forever)
    fs.rmSync(path.join(l.w.rec, 'zenity.args'));
    expect((await run(l, ['--desktop'], { XDG_RUNTIME_DIR: l.w.dir })).code).toBe(1);
    expect(fs.existsSync(path.join(l.w.rec, 'zenity.args'))).toBe(false);
    fs.rmSync(path.join(l.w.bin, 'zenity'));

    // kdialog: yes = the link button
    l.w.fake('kdialog', `printf '%s\\n' "$@" > "$HLG_REC/kdialog.args"\nexit 0\n`);
    expect((await run(l, ['--desktop'], { WAYLAND_DISPLAY: 'wayland-0' })).code).toBe(1);
    expect(fs.readFileSync(path.join(l.w.rec, 'kdialog.args'), 'utf8')).toBe(
      ['--title', DESKTOP_TEXT.nodeMissingTitle, '--yes-label', DESKTOP_TEXT.nodeLink, '--no-label', 'OK', '--warningyesno', DESKTOP_TEXT.nodeMissingText, ''].join('\n'),
    );
    expect(l.w.records('xdg-open').length).toBe(2);

    // osascript (macOS) first: the button returned
    l.w.fake('osascript', `printf '%s\\n' "$@" > "$HLG_REC/osascript.args"\nprintf 'button returned:%s\\n' ${shQuote(DESKTOP_TEXT.nodeLink)}\n`);
    expect((await run(l, ['--desktop'])).code).toBe(1);
    const args = fs.readFileSync(path.join(l.w.rec, 'osascript.args'), 'utf8').split('\n');
    expect(args.slice(-4)).toEqual([DESKTOP_TEXT.nodeMissingTitle, DESKTOP_TEXT.nodeMissingText, DESKTOP_TEXT.nodeLink, '']);
    expect(l.w.records('open')).toEqual(['https://nodejs.org/en/download']);
  });
});

const DBUS_RUN_SESSION = fs.existsSync('/usr/bin/dbus-run-session') ? '/usr/bin/dbus-run-session' : null;
const realZenity = ZENITY && XVFB_RUN && DBUS_RUN_SESSION && SYSTEM_NODES.length === 0;
describe.skipIf(!realZenity)(
  realZenity ? 'the launcher with the real zenity (Xvfb, a private D-Bus session)' : 'the real zenity — skipped: needs zenity, xvfb-run and dbus-run-session, and no system Node',
  () => {
    // The display never outlives the test (xvfbTestKit.ts) and the run's limit kills its whole process group: a
    // spawnSync(xvfb-run …, { timeout }) here once killed only xvfb-run's shell and left its Xvfb running under init.
    afterEach(stopAllXvfb);
    afterAll(() => expect(xvfbLeftovers()).toEqual([]));

    it('shows the no-Node dialog: zenity accepts every option and opens a window (closed by --timeout)', async () => {
      const l = await layout(SHELLS[0], { node: null });
      // a zenity that runs the real one, closing its window after 1 s, and records the exit code (5 = timed out)
      l.w.fake('zenity', `${ZENITY} --timeout=1 "$@" 2>>"$HLG_REC/zenity.err"\nrc=$?\nprintf '%s\\n' "$rc" >> "$HLG_REC/zenity.rc"\nexit $rc\n`);
      const env = Object.entries({ ...l.w.env }).map(([k, v]) => `${k}=${v}`);
      await withXvfb(async (x) => {
        const r = await runInGroup(DBUS_RUN_SESSION!, ['--', 'sh', '-c', 'exec env -i DISPLAY="$DISPLAY" XAUTHORITY="$XAUTHORITY" DBUS_SESSION_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS" "$@"', 'sh', ...env, l.launcher, '--desktop'], {
          timeoutMs: 60_000,
          env: { PATH: process.env.PATH, HOME: l.w.home, ...x.env },
        });
        expect(r.timedOut, r.stderr).toBe(false);
        expect(r.status).toBe(1);
        const why = fs.existsSync(path.join(l.w.rec, 'zenity.err')) ? fs.readFileSync(path.join(l.w.rec, 'zenity.err'), 'utf8') : '';
        expect(fs.readFileSync(path.join(l.w.rec, 'zenity.rc'), 'utf8'), why).toBe('5\n');
        expect(l.w.records('xdg-open')).toEqual([]);
      });
    }, 90_000);
  },
);
