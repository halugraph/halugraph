/**
 * The folder picker (spec §14.5 step 3): the pure command builders for every platform (a `platform` argument, so the
 * Windows and macOS forms are tested here on Linux), the activation token, and the runner against fake programs —
 * asserted by the order of events, never by durations: a fake that prints and then waits for a file proves the answer
 * is used before it exits (the test writes that file only after it saw the answer); a hang is killed at an injected
 * limit. The real zenity runs under `xvfb-run` when both are installed (the title names the reason when not), on a
 * display of xvfbTestKit.ts, which never outlives its test.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DESKTOP_TEXT } from '../../shared/desktop';
import { removeTree } from '../testSpawn';
import {
  ACTIVATION_VARS,
  POWERSHELL_PICKER_SCRIPT,
  UNAVAILABLE_STDERR_RE,
  displayReachable,
  decodePowerShell,
  dialogsOverride,
  encodePowerShell,
  launcherExe,
  parsePickedLine,
  pickFolder,
  pickerCommands,
  programCommand,
  runDialogProcess,
  takeActivationToken,
  type DialogCommand,
} from './picker';
import { startXvfb, stopAllXvfb, xvfbLeftovers } from './xvfbTestKit';

const WIN = process.platform === 'win32';
const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
});

/** Values a shell or PowerShell would expand or split on. */
const HOSTILE = ['$(touch /tmp/pwned)', "it's", 'say "hi"', 'a; rm -rf ~', 'back`tick`', '100% %PATH%', 'ünï 日本 ✨', 'with  spaces ', '-starts-with-dash'];

describe('dialogsOverride, displayReachable, launcherExe', () => {
  it('HALUGRAPH_DIALOGS: none, a program, or not set (empty = not set)', () => {
    expect(dialogsOverride({ HALUGRAPH_DIALOGS: 'none' })).toBe('none');
    expect(dialogsOverride({ HALUGRAPH_DIALOGS: 'NONE' })).toBe('none');
    expect(dialogsOverride({ HALUGRAPH_DIALOGS: '/x/fake dialogs.mjs' })).toEqual({ program: '/x/fake dialogs.mjs' });
    expect(dialogsOverride({ HALUGRAPH_DIALOGS: '' })).toBeNull();
    expect(dialogsOverride({})).toBeNull();
  });

  it('a display is reachable with WAYLAND_DISPLAY or DISPLAY, or $XDG_RUNTIME_DIR/wayland-0 (WSLg)', () => {
    const none = () => false;
    expect(displayReachable({ DISPLAY: ':0' }, none)).toBe(true);
    expect(displayReachable({ WAYLAND_DISPLAY: 'wayland-1' }, none)).toBe(true);
    expect(displayReachable({ DISPLAY: '' }, none)).toBe(false);
    expect(displayReachable({}, none)).toBe(false);
    const seen: string[] = [];
    expect(displayReachable({ XDG_RUNTIME_DIR: '/run/user/7' }, (p) => (seen.push(p), p === '/run/user/7/wayland-0'))).toBe(true);
    expect(seen).toEqual(['/run/user/7/wayland-0']);
    expect(displayReachable({ XDG_RUNTIME_DIR: 'relative' }, () => true)).toBe(false);
  });

  it('HALUGRAPH_LAUNCHER counts on Windows only when it is a halugraph.exe', () => {
    expect(launcherExe({ HALUGRAPH_LAUNCHER: 'C:\\Users\\Ada\\AppData\\Local\\Programs\\halugraph\\halugraph.exe' }, 'win32')).toBe('C:\\Users\\Ada\\AppData\\Local\\Programs\\halugraph\\halugraph.exe');
    expect(launcherExe({ HALUGRAPH_LAUNCHER: 'D:\\x\\HALUGRAPH.EXE' }, 'win32')).toBe('D:\\x\\HALUGRAPH.EXE');
    expect(launcherExe({ HALUGRAPH_LAUNCHER: '/home/ada/.local/share/halugraph/halugraph' }, 'win32')).toBeNull();
    expect(launcherExe({ HALUGRAPH_LAUNCHER: 'C:\\x\\other.exe' }, 'win32')).toBeNull();
    expect(launcherExe({ HALUGRAPH_LAUNCHER: '/b/halugraph.exe' }, 'linux')).toBeNull();
    expect(launcherExe({}, 'win32')).toBeNull();
  });
});

describe('pickerCommands — the builders (pure, per platform)', () => {
  const title = DESKTOP_TEXT.pickerTitle;

  it('Windows: halugraph.exe --pick-folder first (when the launcher is one), then PowerShell 5.1 with a fixed script', () => {
    const cmds = pickerCommands({ platform: 'win32', env: { HALUGRAPH_LAUNCHER: 'C:\\B\\halugraph.exe' } }, { title, start: 'C:\\Users\\Ada' });
    expect(cmds.map((c) => c.backend)).toEqual(['halugraph.exe', 'powershell']);
    expect(cmds[0]).toEqual({ backend: 'halugraph.exe', command: 'C:\\B\\halugraph.exe', args: ['--pick-folder', '--title', title, '--start', 'C:\\Users\\Ada'] });
    expect(cmds[1].command).toBe('powershell.exe');
    expect(cmds[1].args.slice(0, -1)).toEqual(['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand']);
    expect(decodePowerShell(cmds[1].args[cmds[1].args.length - 1])).toBe(POWERSHELL_PICKER_SCRIPT);
    expect(cmds[1].env).toEqual({ HLG_TITLE: title, HLG_START: 'C:\\Users\\Ada' });
    // no launcher (a checkout on Windows): PowerShell only
    expect(pickerCommands({ platform: 'win32', env: {} }, { title, start: 'C:\\x' }).map((c) => c.backend)).toEqual(['powershell']);
  });

  it('Windows: hostile titles and start folders never reach the PowerShell command line — the script text is identical, the values are only in the environment', () => {
    const scripts = new Set<string>();
    for (const value of HOSTILE) {
      const [ps] = pickerCommands({ platform: 'win32', env: {} }, { title: value, start: `C:\\Users\\${value}` });
      scripts.add(ps.args.join('\u0000'));
      expect(ps.args.join(' ')).not.toContain(value);
      expect(ps.env).toEqual({ HLG_TITLE: value, HLG_START: `C:\\Users\\${value}` });
    }
    expect(scripts.size).toBe(1);
    // the script reads only $env:HLG_* (never $args), sets UTF-8 output, uses the old FolderBrowserDialog
    expect(POWERSHELL_PICKER_SCRIPT).not.toMatch(/\$args|\$input/i);
    expect(POWERSHELL_PICKER_SCRIPT.match(/\$env:[A-Za-z_]+/g)!.every((v) => /^\$env:HLG_/.test(v))).toBe(true);
    expect(POWERSHELL_PICKER_SCRIPT).toMatch(/\[Console\]::OutputEncoding/);
    expect(POWERSHELL_PICKER_SCRIPT).toMatch(/System\.Windows\.Forms\.FolderBrowserDialog/);
  });

  it('encodePowerShell: base64 of UTF-16LE, round trip', () => {
    expect(encodePowerShell('ab')).toBe(Buffer.from('ab', 'utf16le').toString('base64'));
    expect(decodePowerShell(encodePowerShell(POWERSHELL_PICKER_SCRIPT))).toBe(POWERSHELL_PICKER_SCRIPT);
  });

  it('macOS: osascript with the values only as argv after --; nothing else', () => {
    for (const value of HOSTILE) {
      const cmds = pickerCommands({ platform: 'darwin', env: {} }, { title: value, start: `/Users/ada/${value}` });
      expect(cmds).toHaveLength(1);
      const [c] = cmds;
      expect(c.backend).toBe('osascript');
      expect(c.command).toBe('osascript');
      const dash = c.args.indexOf('--');
      expect(c.args.slice(dash + 1)).toEqual([value, `/Users/ada/${value}`]);
      expect(c.args.slice(0, dash).join(' ')).not.toContain(value);
      expect(c.args.slice(0, dash)).toEqual([
        '-e',
        'on run argv',
        '-e',
        'activate',
        '-e',
        'POSIX path of (choose folder with prompt (item 1 of argv) default location (POSIX file (item 2 of argv)))',
        '-e',
        'end run',
      ]);
    }
  });

  it('Linux with a display: zenity, then kdialog — plain arguments (no shell)', () => {
    const cmds = pickerCommands({ platform: 'linux', env: { DISPLAY: ':1' } }, { title, start: '/home/ada/my $(x) projects' });
    expect(cmds).toEqual<DialogCommand[]>([
      { backend: 'zenity', command: 'zenity', args: ['--file-selection', '--directory', `--title=${title}`, '--filename=/home/ada/my $(x) projects/'] },
      { backend: 'kdialog', command: 'kdialog', args: ['--getexistingdirectory', '/home/ada/my $(x) projects', '--title', title] },
    ]);
    // the start folder's own trailing slash is not doubled
    expect(pickerCommands({ platform: 'linux', env: { DISPLAY: ':1' } }, { title, start: '/' })[0].args[3]).toBe('--filename=/');
  });

  it('Linux without a display: no native picker (the start page or noProjectHere follows)', () => {
    expect(pickerCommands({ platform: 'linux', env: {}, exists: () => false }, { title, start: '/home/ada' })).toEqual([]);
    expect(pickerCommands({ platform: 'freebsd', env: { DISPLAY: ':0' } }, { title, start: '/home/ada' }).map((c) => c.backend)).toEqual(['zenity', 'kdialog']);
  });

  it('HALUGRAPH_DIALOGS=none: nothing; =<program>: only that program, with halugraph.exe --pick-folder arguments', () => {
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      expect(pickerCommands({ platform, env: { HALUGRAPH_DIALOGS: 'none', DISPLAY: ':0', HALUGRAPH_LAUNCHER: 'C:\\B\\halugraph.exe' } }, { title, start: '/s' })).toEqual([]);
      const [c, ...rest] = pickerCommands({ platform, env: { HALUGRAPH_DIALOGS: '/t/fake dialogs', DISPLAY: ':0' } }, { title, start: '/s' });
      expect(rest).toEqual([]);
      expect(c).toEqual({ backend: 'program', command: '/t/fake dialogs', args: ['--pick-folder', '--title', title, '--start', '/s'] });
    }
  });

  it('programCommand: a .js / .mjs / .cjs program runs with this Node (any platform); anything else directly', () => {
    expect(programCommand('/t/fake.mjs', ['--x'], '/usr/bin/node')).toEqual({ backend: 'program', command: '/usr/bin/node', args: ['/t/fake.mjs', '--x'] });
    expect(programCommand('C:\\t\\fake.CJS', [], 'C:\\node.exe')).toEqual({ backend: 'program', command: 'C:\\node.exe', args: ['C:\\t\\fake.CJS'] });
    expect(programCommand('/t/fake', ['a'], '/usr/bin/node')).toEqual({ backend: 'program', command: '/t/fake', args: ['a'] });
  });

  it('parsePickedLine: CR dropped; osascript\'s trailing / dropped (a root kept); relative or empty → null', () => {
    expect(parsePickedLine('osascript', '/Users/ada/My Synth/', 'darwin')).toBe('/Users/ada/My Synth');
    expect(parsePickedLine('osascript', '/', 'darwin')).toBe('/');
    expect(parsePickedLine('zenity', '/home/ada/x\r', 'linux')).toBe('/home/ada/x');
    expect(parsePickedLine('powershell', 'C:\\Users\\Ada\\pick ü日本\r', 'win32')).toBe('C:\\Users\\Ada\\pick ü日本');
    expect(parsePickedLine('halugraph.exe', 'C:\\', 'win32')).toBe('C:\\');
    expect(parsePickedLine('zenity', 'relative/x', 'linux')).toBeNull();
    expect(parsePickedLine('zenity', '', 'linux')).toBeNull();
    expect(parsePickedLine('powershell', '\\rel', 'win32')).toBeNull();
  });

  it('the unavailable pattern: display errors and -1713, not a cancel', () => {
    for (const s of ['(zenity:1): Gtk-WARNING **: cannot open display: :9', 'Failed to open display', 'kdialog: no display', 'execution error: No user interaction allowed. (-1713)']) {
      expect(UNAVAILABLE_STDERR_RE.test(s), s).toBe(true);
    }
    expect(UNAVAILABLE_STDERR_RE.test('execution error: User canceled. (-128)')).toBe(false);
  });
});

describe('the activation token (Linux .desktop launches)', () => {
  it('is taken out of the environment and goes to the first dialog only', () => {
    const env: Record<string, string | undefined> = { XDG_ACTIVATION_TOKEN: 'tok', DESKTOP_STARTUP_ID: 'sid', PATH: '/bin' };
    const token = takeActivationToken(env);
    expect(env).toEqual({ PATH: '/bin' });
    expect(token.next()).toEqual({ XDG_ACTIVATION_TOKEN: 'tok', DESKTOP_STARTUP_ID: 'sid' });
    expect(token.next()).toEqual({});
    expect(ACTIVATION_VARS).toEqual(['XDG_ACTIVATION_TOKEN', 'DESKTOP_STARTUP_ID']);
  });

  it('a dialog that could not be started gives it back (the next one gets it)', () => {
    const token = takeActivationToken({ XDG_ACTIVATION_TOKEN: 'tok' });
    const vars = token.next();
    token.giveBack(vars);
    expect(token.next()).toEqual({ XDG_ACTIVATION_TOKEN: 'tok' });
    expect(takeActivationToken({}).next()).toEqual({});
  });
});

/** A fake dialog program (Node), behaviour by its first argument after the mode arguments. */
async function fakeProgram(dir: string, body: string): Promise<string> {
  const file = path.join(dir, `fake-${Math.abs(hash(body))}.mjs`);
  await fsp.writeFile(file, `import fs from 'node:fs';\nconst args = process.argv.slice(2);\n${body}\n`);
  return file;
}
function hash(s: string): number {
  let h = 7;
  for (const c of s) h = (h * 31 + c.codePointAt(0)!) | 0;
  return h;
}

async function waitForFile(file: string, what: string): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (fs.existsSync(file)) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('runDialogProcess and pickFolder against fake programs', () => {
  it('prints a path → picked; the answer is used BEFORE the program exits (it waits for a file written after the answer)', async () => {
    const dir = await tmp('hlg-pick-');
    const release = path.join(dir, 'release');
    const exited = path.join(dir, 'exited');
    const picked = path.join(dir, 'pick here ü日本 ✨');
    const prog = await fakeProgram(
      dir,
      `fs.writeFileSync(${JSON.stringify(path.join(dir, 'args.json'))}, JSON.stringify(args));
process.stdout.write(${JSON.stringify(`${picked}\n`)});
const wait = () => { if (fs.existsSync(${JSON.stringify(release)})) { fs.writeFileSync(${JSON.stringify(exited)}, ''); process.exit(0); } setTimeout(wait, 10); };
wait();`,
    );
    const env = { HALUGRAPH_DIALOGS: prog };
    const res = await pickFolder({ platform: process.platform, env }, { title: 'T ✨', start: dir });
    expect(res).toEqual({ kind: 'picked', path: picked, backend: 'program' });
    expect(fs.existsSync(exited)).toBe(false); // still running: the answer did not wait for the exit
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'args.json'), 'utf8'))).toEqual(['--pick-folder', '--title', 'T ✨', '--start', dir]);
    await fsp.writeFile(release, '');
    await waitForFile(exited, 'the fake to exit');
  });

  it('a path printed without a line end, then exit 0 → picked', async () => {
    const dir = await tmp('hlg-pick-noeol-');
    const prog = await fakeProgram(dir, `process.stdout.write(${JSON.stringify(dir)}); process.exit(0);`);
    expect(await pickFolder({ platform: process.platform, env: { HALUGRAPH_DIALOGS: prog } }, { title: 't', start: dir })).toMatchObject({ kind: 'picked', path: dir });
  });

  it('exit 1 with nothing printed → cancel; "cannot open display" / -1713 on stderr → unavailable', async () => {
    const dir = await tmp('hlg-pick-cancel-');
    const cancel = await fakeProgram(dir, `process.stderr.write('execution error: User canceled. (-128)\\n'); process.exit(1);`);
    expect(await pickFolder({ platform: process.platform, env: { HALUGRAPH_DIALOGS: cancel } }, { title: 't', start: dir })).toEqual({ kind: 'cancel', backend: 'program' });
    for (const msg of ['(zenity:4): Gtk-WARNING **: cannot open display: ', 'execution error: No user interaction allowed. (-1713)']) {
      const prog = await fakeProgram(dir, `process.stderr.write(${JSON.stringify(`${msg}\n`)}); process.exit(1);`);
      const res = await pickFolder({ platform: process.platform, env: { HALUGRAPH_DIALOGS: prog } }, { title: 't', start: dir });
      expect(res.kind, msg).toBe('unavailable');
    }
  });

  it('exit 2 (halugraph.exe: failed), exit 0 without output, a relative answer → unavailable with the reason', async () => {
    const dir = await tmp('hlg-pick-fail-');
    for (const [body, reason] of [
      [`process.stderr.write('no COM\\n'); process.exit(2);`, /exited with code 2/],
      ['process.exit(0);', /exited with code 0/],
      [`process.stdout.write('relative/path\\n');`, /not a folder path/],
    ] as const) {
      const prog = await fakeProgram(dir, body);
      const res = await pickFolder({ platform: process.platform, env: { HALUGRAPH_DIALOGS: prog } }, { title: 't', start: dir });
      expect(res.kind).toBe('unavailable');
      if (res.kind === 'unavailable') expect(res.reasons.join('\n')).toMatch(reason);
    }
  });

  it('a program that cannot be started → unavailable; a hang → killed at the injected limit, unavailable', async () => {
    const dir = await tmp('hlg-pick-hang-');
    const missing = await pickFolder({ platform: 'linux', env: { HALUGRAPH_DIALOGS: path.join(dir, 'no such program') } }, { title: 't', start: dir });
    expect(missing.kind).toBe('unavailable');
    if (missing.kind === 'unavailable') expect(missing.reasons[0]).toMatch(/cannot start/);
    const pidFile = path.join(dir, 'pid');
    const hang = await fakeProgram(dir, `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
    // the limit fires only once the fake runs (its pid file exists): order, not duration
    let fire: () => void = () => undefined;
    const limit = { start: (onLimit: () => void) => (fire = onLimit, { cancel: () => undefined }) };
    const pending = runDialogProcess(programCommand(hang, []), { env: process.env, untilFirstLine: true, limit });
    await waitForFile(pidFile, 'the hanging fake');
    fire();
    const out = await pending;
    expect(out.timedOut).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    for (let i = 0; i < 500 && alive(pid); i++) await new Promise((r) => setTimeout(r, 10));
    expect(alive(pid)).toBe(false);
  });

  it('the first program unavailable → the next one is tried; the activation token goes to the first that starts only', async () => {
    const dir = await tmp('hlg-pick-chain-');
    const log = path.join(dir, 'tokens.log');
    const record = (answer: string) =>
      `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify([process.env.XDG_ACTIVATION_TOKEN ?? null, process.env.DESKTOP_STARTUP_ID ?? null]) + '\\n'); ${answer}`;
    const unavailable = await fakeProgram(dir, record(`process.stderr.write('cannot open display\\n'); process.exit(1);`));
    const good = await fakeProgram(dir, record(`process.stdout.write(${JSON.stringify(`${dir}\n`)});`));
    const env: Record<string, string | undefined> = { XDG_ACTIVATION_TOKEN: 'tok-1', DESKTOP_STARTUP_ID: 'sid-1', PATH: process.env.PATH };
    const token = takeActivationToken(env);
    expect(env.XDG_ACTIVATION_TOKEN).toBeUndefined();
    const cmds = [programCommand(path.join(dir, 'missing.mjs-not'), []), programCommand(unavailable, []), programCommand(good, [])];
    const res = await pickFolder({ platform: process.platform, env }, { title: 't', start: dir }, { commands: cmds, token });
    expect(res).toMatchObject({ kind: 'picked', path: dir });
    // the missing program never ran (the token came back), the unavailable one got it, the good one did not
    expect(fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l))).toEqual([
      ['tok-1', 'sid-1'],
      [null, null],
    ]);
  });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------
// The real zenity (Linux): under xvfb-run, keys sent with XTest (python3 + libXtst)
// ---------------------------------------------------------------------------------------------------

function which(cmd: string): boolean {
  return spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0;
}
const xtestOk = !WIN && spawnSync('python3', ['-c', "import ctypes; ctypes.cdll.LoadLibrary('libXtst.so.6'); ctypes.cdll.LoadLibrary('libX11.so.6')"], { stdio: 'ignore' }).status === 0;
const REAL_ZENITY = !WIN && which('zenity') && which('xvfb-run') && which('xwininfo') && xtestOk;
const realZenityReason = WIN ? 'Linux only' : 'needs zenity, xvfb-run, xwininfo and python3 with libXtst';

/** Press a key on the X display of `env` (XTest). */
function pressKey(env: NodeJS.ProcessEnv, key: string): void {
  const py = `import ctypes,sys
x=ctypes.cdll.LoadLibrary('libX11.so.6'); t=ctypes.cdll.LoadLibrary('libXtst.so.6')
x.XOpenDisplay.restype=ctypes.c_void_p; d=x.XOpenDisplay(None)
x.XStringToKeysym.restype=ctypes.c_ulong; x.XKeysymToKeycode.argtypes=[ctypes.c_void_p,ctypes.c_ulong]
k=x.XKeysymToKeycode(d,x.XStringToKeysym(sys.argv[1].encode()))
t.XTestFakeKeyEvent.argtypes=[ctypes.c_void_p,ctypes.c_uint,ctypes.c_int,ctypes.c_ulong]
t.XTestFakeKeyEvent(d,k,1,0); t.XTestFakeKeyEvent(d,k,0,0); x.XFlush.argtypes=[ctypes.c_void_p]; x.XFlush(d)`;
  spawnSync('python3', ['-c', py, key], { env, stdio: 'ignore' });
}

function windowShown(env: NodeJS.ProcessEnv, title: string): boolean {
  const r = spawnSync('xwininfo', ['-root', '-tree'], { env, encoding: 'utf8' });
  return r.status === 0 && r.stdout.includes(`"${title}"`);
}

describe.runIf(REAL_ZENITY)('the real zenity under xvfb-run (Linux)', () => {
  // the display never outlives its test (xvfbTestKit.ts): stopped by the test, by this hook when the test failed or
  // timed out first, or by its watchdog when the runner dies; nothing of it may be left at the end
  afterEach(stopAllXvfb);
  afterAll(() => expect(xvfbLeftovers()).toEqual([]));

  it('opens on the start folder; Return picks it — the folder comes back byte for byte (spaces, unicode)', async () => {
    const x = await startXvfb();
    try {
      const dir = await tmp('hlg-zenity-');
      const start = path.join(dir, 'pick here ü日本 ✨');
      await fsp.mkdir(start);
      const title = `halugraph test ${process.pid}`;
      const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: dir, ...x.env, DBUS_SESSION_BUS_ADDRESS: 'disabled:', XDG_RUNTIME_DIR: dir, LANG: 'C.UTF-8' };
      const pending = pickFolder({ platform: 'linux', env }, { title, start });
      let settled = false;
      void pending.then(() => (settled = true));
      for (let i = 0; i < 3000 && !windowShown(env, title); i++) await new Promise((r) => setTimeout(r, 10));
      expect(windowShown(env, title)).toBe(true);
      for (let i = 0; i < 50 && !settled; i++) {
        pressKey(env, 'Return');
        for (let j = 0; j < 50 && !settled; j++) await new Promise((r) => setTimeout(r, 10));
      }
      expect(await pending).toEqual({ kind: 'picked', path: start, backend: 'zenity' });
    } finally {
      await x.stop();
    }
  }, 60_000);

  it('Escape is a cancel', async () => {
    const x = await startXvfb();
    try {
      const dir = await tmp('hlg-zenity-esc-');
      const title = `halugraph cancel ${process.pid}`;
      const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: dir, ...x.env, DBUS_SESSION_BUS_ADDRESS: 'disabled:', XDG_RUNTIME_DIR: dir };
      const pending = pickFolder({ platform: 'linux', env }, { title, start: dir });
      let settled = false;
      void pending.then(() => (settled = true));
      for (let i = 0; i < 3000 && !windowShown(env, title); i++) await new Promise((r) => setTimeout(r, 10));
      for (let i = 0; i < 50 && !settled; i++) {
        pressKey(env, 'Escape');
        for (let j = 0; j < 50 && !settled; j++) await new Promise((r) => setTimeout(r, 10));
      }
      expect(await pending).toEqual({ kind: 'cancel', backend: 'zenity' });
    } finally {
      await x.stop();
    }
  }, 60_000);

  it('no display reachable → zenity says so → unavailable (not a cancel)', async () => {
    const dir = await tmp('hlg-zenity-nodisp-');
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: dir, DISPLAY: ':0', DBUS_SESSION_BUS_ADDRESS: 'disabled:', XDG_RUNTIME_DIR: dir };
    // DISPLAY names a display nobody serves: the builder offers zenity, zenity cannot open it
    env.DISPLAY = ':93761';
    const res = await pickFolder({ platform: 'linux', env }, { title: 't', start: dir }, { commands: pickerCommands({ platform: 'linux', env }, { title: 't', start: dir }).slice(0, 1) });
    expect(res.kind).toBe('unavailable');
  }, 60_000);
});

it.skipIf(REAL_ZENITY)(`the real zenity under xvfb-run — skipped: ${realZenityReason}`, () => undefined);

// Real Windows: the PowerShell fallback with hostile values in its environment, and a cancel. This machine has no
// Windows (scripts/win-test.mjs needs WSL), so the suite names its reason; the builders above cover the command lines.
it.skip('real Windows (win-test, key installers-wp2): the PowerShell picker with hostile values and a cancel — skipped: no Windows machine is reachable from this build machine', () => undefined);
