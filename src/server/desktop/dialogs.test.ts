/**
 * Confirm and message dialogs (spec §14.5 Dialogs): the builders per platform (pure, `platform` argument), the answer
 * of each backend's exit code / output, and the runner against fake programs; the real zenity under xvfb-run when it
 * is there (the title names the reason when not), on a display of xvfbTestKit.ts, which never outlives its test.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DESKTOP_TEXT } from '../../shared/desktop';
import { removeTree } from '../testSpawn';
import {
  POWERSHELL_CONFIRM_SCRIPT,
  POWERSHELL_MESSAGE_SCRIPT,
  confirmAnswer,
  confirmCommands,
  confirmDialog,
  messageAnswer,
  messageCommands,
  messageDialog,
  messageText,
} from './dialogs';
import { decodePowerShell, programCommand, takeActivationToken, type DialogOutcome } from './picker';
import { stopAllXvfb, withXvfb as withDisplay, xvfbLeftovers } from './xvfbTestKit';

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

const HOSTILE = ['$(touch /tmp/pwned)', "it's", 'say "hi"', 'a; rm -rf ~', 'back`tick`', '100% %PATH%', '<b>bold</b> & co', 'ünï 日本 ✨'];
const confirm = { title: DESKTOP_TEXT.confirmTitle, text: 'the question', yes: DESKTOP_TEXT.confirmYes, no: DESKTOP_TEXT.confirmNo };
const out = (o: Partial<DialogOutcome>): DialogOutcome => ({ code: 0, firstLine: null, stderr: '', timedOut: false, ...o });

describe('confirmCommands', () => {
  it('Windows: halugraph.exe --confirm, else PowerShell MessageBox YesNo — values only in the environment', () => {
    const cmds = confirmCommands({ platform: 'win32', env: { HALUGRAPH_LAUNCHER: 'C:\\B\\halugraph.exe' } }, confirm);
    expect(cmds[0]).toEqual({ backend: 'halugraph.exe', command: 'C:\\B\\halugraph.exe', args: ['--confirm', '--title', confirm.title, '--text', 'the question', '--yes', confirm.yes, '--no', confirm.no] });
    expect(cmds[1].backend).toBe('powershell');
    expect(decodePowerShell(cmds[1].args[cmds[1].args.length - 1])).toBe(POWERSHELL_CONFIRM_SCRIPT);
    const scripts = new Set<string>();
    for (const v of HOSTILE) {
      const [ps] = confirmCommands({ platform: 'win32', env: {} }, { ...confirm, text: v, title: v });
      scripts.add(ps.args.join('\u0000'));
      expect(ps.env).toEqual({ HLG_TITLE: v, HLG_TEXT: v });
    }
    expect(scripts.size).toBe(1);
    expect(POWERSHELL_CONFIRM_SCRIPT).toMatch(/MessageBox\]::Show\(/);
    expect(POWERSHELL_CONFIRM_SCRIPT).toMatch(/YesNo/);
    expect(POWERSHELL_CONFIRM_SCRIPT.match(/\$env:[A-Za-z_]+/g)!.every((x) => /^\$env:HLG_/.test(x))).toBe(true);
    expect(POWERSHELL_CONFIRM_SCRIPT).not.toMatch(/\$args/i);
  });

  it('macOS: osascript display dialog, buttons {no, yes}, default 2, caution — values only as argv', () => {
    for (const v of HOSTILE) {
      const [c] = confirmCommands({ platform: 'darwin', env: {} }, { title: v, text: v, yes: confirm.yes, no: confirm.no });
      const dash = c.args.indexOf('--');
      expect(c.args.slice(dash + 1)).toEqual([v, v, confirm.yes, confirm.no]);
      const script = c.args.slice(0, dash).filter((_, i) => i % 2 === 1).join('\n');
      expect(script).not.toContain(v);
      expect(script).toMatch(/display dialog \(item 2 of argv\) with title \(item 1 of argv\) buttons \{\(item 4 of argv\), \(item 3 of argv\)\} default button 2 with icon caution/);
    }
  });

  it('Linux with a display: zenity --question (no Pango markup), else kdialog --yesno; none without a display', () => {
    const cmds = confirmCommands({ platform: 'linux', env: { DISPLAY: ':0' } }, { ...confirm, text: '<b>x</b> & y' });
    expect(cmds).toEqual([
      { backend: 'zenity', command: 'zenity', args: ['--question', `--title=${confirm.title}`, '--text=<b>x</b> & y', '--no-markup', `--ok-label=${confirm.yes}`, `--cancel-label=${confirm.no}`, '--width=520'] },
      { backend: 'kdialog', command: 'kdialog', args: ['--title', confirm.title, '--yesno', '<b>x</b> & y', '--yes-label', confirm.yes, '--no-label', confirm.no] },
    ]);
    expect(confirmCommands({ platform: 'linux', env: {}, exists: () => false }, confirm)).toEqual([]);
  });

  it('HALUGRAPH_DIALOGS: none → nothing; a program → halugraph.exe --confirm arguments', () => {
    expect(confirmCommands({ platform: 'linux', env: { HALUGRAPH_DIALOGS: 'none', DISPLAY: ':0' } }, confirm)).toEqual([]);
    expect(confirmCommands({ platform: 'darwin', env: { HALUGRAPH_DIALOGS: '/t/d' } }, confirm)).toEqual([
      { backend: 'program', command: '/t/d', args: ['--confirm', '--title', confirm.title, '--text', 'the question', '--yes', confirm.yes, '--no', confirm.no] },
    ]);
  });
});

describe('messageCommands and messageText', () => {
  const link = { label: DESKTOP_TEXT.getGit, url: 'https://git-scm.com/downloads' };

  it('Windows: halugraph.exe --message [--link], else PowerShell MessageBox with the link as text', () => {
    const cmds = messageCommands({ platform: 'win32', env: { HALUGRAPH_LAUNCHER: 'C:\\B\\halugraph.exe' } }, { title: 't', text: 'x', link });
    expect(cmds[0].args).toEqual(['--message', '--title', 't', '--text', 'x', '--link', DESKTOP_TEXT.getGit]);
    expect(cmds[1].env).toEqual({ HLG_TITLE: 't', HLG_TEXT: messageText('x', link) });
    expect(decodePowerShell(cmds[1].args[cmds[1].args.length - 1])).toBe(POWERSHELL_MESSAGE_SCRIPT);
    expect(messageCommands({ platform: 'win32', env: { HALUGRAPH_LAUNCHER: 'C:\\B\\halugraph.exe' } }, { title: 't', text: 'x' })[0].args).toEqual(['--message', '--title', 't', '--text', 'x']);
  });

  it('macOS: display dialog with OK (+ the link button); Linux: zenity --error / kdialog --error with the link as text', () => {
    const [mac] = messageCommands({ platform: 'darwin', env: {} }, { title: 't', text: 'x', link });
    expect(mac.args.slice(mac.args.indexOf('--') + 1)).toEqual(['t', 'x', DESKTOP_TEXT.getGit]);
    const [noLink] = messageCommands({ platform: 'darwin', env: {} }, { title: 't', text: 'x' });
    expect(noLink.args.slice(noLink.args.indexOf('--') + 1)).toEqual(['t', 'x']);
    expect(messageCommands({ platform: 'linux', env: { WAYLAND_DISPLAY: 'w' } }, { title: 't', text: 'x', link })).toEqual([
      { backend: 'zenity', command: 'zenity', args: ['--error', '--title=t', `--text=${messageText('x', link)}`, '--no-markup', '--width=520'] },
      { backend: 'kdialog', command: 'kdialog', args: ['--title', 't', '--error', messageText('x', link)] },
    ]);
  });

  it('messageText: the link on its own line after the text', () => {
    expect(messageText('a', link)).toBe('a\n\nGet Git: https://git-scm.com/downloads');
    expect(messageText('a')).toBe('a');
  });
});

describe('the answers', () => {
  it('confirm: 0 yes / 1 no for halugraph.exe, a program, PowerShell, zenity, kdialog; display errors and anything else unavailable', () => {
    for (const b of ['halugraph.exe', 'program', 'powershell', 'zenity', 'kdialog'] as const) {
      expect(confirmAnswer(b, out({ code: 0 })), b).toBe('yes');
      expect(confirmAnswer(b, out({ code: 1 })), b).toBe('no');
      expect(confirmAnswer(b, out({ code: 1, stderr: 'Gtk-WARNING: cannot open display' })), b).toBe('unavailable');
      expect(confirmAnswer(b, out({ code: 2 })), b).toBe('unavailable');
      expect(confirmAnswer(b, out({ code: null, timedOut: true })), b).toBe('unavailable');
      expect(confirmAnswer(b, out({ code: null, spawnError: 'ENOENT' })), b).toBe('unavailable');
    }
  });

  it('confirm: osascript prints yes / no; -128 is no; -1713 unavailable', () => {
    expect(confirmAnswer('osascript', out({ code: 0, firstLine: 'yes' }))).toBe('yes');
    expect(confirmAnswer('osascript', out({ code: 0, firstLine: 'no' }))).toBe('no');
    expect(confirmAnswer('osascript', out({ code: 1, stderr: 'execution error: User canceled. (-128)' }))).toBe('no');
    expect(confirmAnswer('osascript', out({ code: 1, stderr: 'execution error: No user interaction allowed. (-1713)' }))).toBe('unavailable');
    expect(confirmAnswer('osascript', out({ code: 0, firstLine: 'maybe' }))).toBe('unavailable');
  });

  it('message: 0 ok, 3 the link (when there is one), a closed window ok; osascript prints ok / link', () => {
    expect(messageAnswer('halugraph.exe', out({ code: 0 }), true)).toBe('ok');
    expect(messageAnswer('halugraph.exe', out({ code: 3 }), true)).toBe('link');
    expect(messageAnswer('program', out({ code: 3 }), false)).toBe('unavailable');
    expect(messageAnswer('zenity', out({ code: 1 }), false)).toBe('ok');
    expect(messageAnswer('zenity', out({ code: 1, stderr: 'cannot open display' }), false)).toBe('unavailable');
    expect(messageAnswer('osascript', out({ code: 0, firstLine: 'link' }), true)).toBe('link');
    expect(messageAnswer('osascript', out({ code: 0, firstLine: 'ok' }), true)).toBe('ok');
    expect(messageAnswer('osascript', out({ code: 1, stderr: '(-128)' }), true)).toBe('ok');
    expect(messageAnswer('powershell', out({ code: 2 }), false)).toBe('unavailable');
  });
});

describe('confirmDialog / messageDialog against a fake program', () => {
  async function fake(dir: string, code: number): Promise<{ prog: string; argsFile: string }> {
    const argsFile = path.join(dir, `args-${code}.json`);
    const prog = path.join(dir, `fake-${code}.mjs`);
    await fsp.writeFile(prog, `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify({ args: process.argv.slice(2), token: process.env.XDG_ACTIVATION_TOKEN ?? null }));\nprocess.exit(${code});\n`);
    return { prog, argsFile };
  }

  it('confirm yes / no; message ok / link — the program gets halugraph.exe\'s arguments and the token once', async () => {
    const dir = await tmp('hlg-dlg-');
    const yes = await fake(dir, 0);
    const no = await fake(dir, 1);
    const link = await fake(dir, 3);
    const env: Record<string, string | undefined> = { XDG_ACTIVATION_TOKEN: 'tok', PATH: process.env.PATH };
    const token = takeActivationToken(env);
    expect(await confirmDialog({ platform: process.platform, env: { ...env, HALUGRAPH_DIALOGS: yes.prog } }, { ...confirm, text: HOSTILE.join(' ') }, { token })).toBe('yes');
    expect(JSON.parse(fs.readFileSync(yes.argsFile, 'utf8'))).toEqual({ args: ['--confirm', '--title', confirm.title, '--text', HOSTILE.join(' '), '--yes', confirm.yes, '--no', confirm.no], token: 'tok' });
    expect(await confirmDialog({ platform: process.platform, env: { ...env, HALUGRAPH_DIALOGS: no.prog } }, confirm, { token })).toBe('no');
    expect(JSON.parse(fs.readFileSync(no.argsFile, 'utf8')).token).toBeNull();
    expect(await messageDialog({ platform: process.platform, env: { ...env, HALUGRAPH_DIALOGS: link.prog } }, { title: 't', text: 'x', link: { label: 'Get Git', url: 'https://git-scm.com/downloads' } }, { token })).toBe('link');
    expect(await messageDialog({ platform: process.platform, env: { ...env, HALUGRAPH_DIALOGS: yes.prog } }, { title: 't', text: 'x' }, { token })).toBe('ok');
  });

  it('no backend → unavailable (a confirm then goes to the start page, a message only to the log)', async () => {
    expect(await confirmDialog({ platform: 'linux', env: { HALUGRAPH_DIALOGS: 'none' } }, confirm)).toBe('unavailable');
    expect(await messageDialog({ platform: 'linux', env: {}, exists: () => false }, { title: 't', text: 'x' })).toBe('unavailable');
    const dir = await tmp('hlg-dlg-missing-');
    expect(await confirmDialog({ platform: 'linux', env: {} }, confirm, { commands: [programCommand(path.join(dir, 'nope'), [])] })).toBe('unavailable');
  });

  it('the first backend unavailable → the next one answers', async () => {
    const dir = await tmp('hlg-dlg-chain-');
    const display = path.join(dir, 'nodisplay.mjs');
    await fsp.writeFile(display, `process.stderr.write('cannot open display\\n'); process.exit(1);\n`);
    const no = await fake(dir, 1);
    expect(await confirmDialog({ platform: 'linux', env: {} }, confirm, { commands: [programCommand(display, []), programCommand(no.prog, [])] })).toBe('no');
  });
});

// ---------------------------------------------------------------------------------------------------
// The real zenity under xvfb-run
// ---------------------------------------------------------------------------------------------------

const has = (cmd: string) => spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0;
const xtest = !WIN && spawnSync('python3', ['-c', "import ctypes; ctypes.cdll.LoadLibrary('libXtst.so.6')"], { stdio: 'ignore' }).status === 0;
const REAL = !WIN && has('zenity') && has('xvfb-run') && has('xwininfo') && xtest;

function press(env: NodeJS.ProcessEnv, key: string): void {
  const py = `import ctypes,sys
x=ctypes.cdll.LoadLibrary('libX11.so.6'); t=ctypes.cdll.LoadLibrary('libXtst.so.6')
x.XOpenDisplay.restype=ctypes.c_void_p; d=x.XOpenDisplay(None)
x.XStringToKeysym.restype=ctypes.c_ulong; x.XKeysymToKeycode.argtypes=[ctypes.c_void_p,ctypes.c_ulong]
k=x.XKeysymToKeycode(d,x.XStringToKeysym(sys.argv[1].encode()))
t.XTestFakeKeyEvent.argtypes=[ctypes.c_void_p,ctypes.c_uint,ctypes.c_int,ctypes.c_ulong]
t.XTestFakeKeyEvent(d,k,1,0); t.XTestFakeKeyEvent(d,k,0,0); x.XFlush.argtypes=[ctypes.c_void_p]; x.XFlush(d)`;
  spawnSync('python3', ['-c', py, key], { env, stdio: 'ignore' });
}

/** `fn` with a display (xvfbTestKit.ts: it never outlives the test) and a client environment for it. */
async function withXvfb<T>(fn: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const dir = await tmp('hlg-dlg-xvfb-');
  return withDisplay((x) => fn({ PATH: process.env.PATH, HOME: dir, ...x.env, DBUS_SESSION_BUS_ADDRESS: 'disabled:', XDG_RUNTIME_DIR: dir, LANG: 'C.UTF-8' }));
}

async function answerWith<T>(env: NodeJS.ProcessEnv, title: string, key: string, pending: Promise<T>): Promise<T> {
  let settled = false;
  void pending.then(() => (settled = true));
  const shown = () => spawnSync('xwininfo', ['-root', '-tree'], { env, encoding: 'utf8' }).stdout?.includes(`"${title}"`);
  for (let i = 0; i < 3000 && !shown(); i++) await new Promise((r) => setTimeout(r, 10));
  for (let i = 0; i < 50 && !settled; i++) {
    press(env, key);
    for (let j = 0; j < 50 && !settled; j++) await new Promise((r) => setTimeout(r, 10));
  }
  return pending;
}

describe.runIf(REAL)('the real zenity under xvfb-run (Linux)', () => {
  afterEach(stopAllXvfb); // a test that failed or timed out before its own stop
  afterAll(() => expect(xvfbLeftovers()).toEqual([]));

  it('confirm: Return → yes (the OK label is the default), Escape → no; a message closes with Return', async () => {
    await withXvfb(async (env) => {
      const ctx = { platform: 'linux' as const, env };
      const t1 = `confirm yes ${process.pid}`;
      expect(await answerWith(env, t1, 'Return', confirmDialog(ctx, { ...confirm, title: t1, text: '“x” is not empty <b>&</b>' }))).toBe('yes');
      const t2 = `confirm no ${process.pid}`;
      expect(await answerWith(env, t2, 'Escape', confirmDialog(ctx, { ...confirm, title: t2 }))).toBe('no');
      const t3 = `message ${process.pid}`;
      expect(await answerWith(env, t3, 'Return', messageDialog(ctx, { title: t3, text: 'refused' }))).toBe('ok');
    });
  }, 90_000);
});

it.skipIf(REAL)('the real zenity dialogs under xvfb-run — skipped: needs zenity, xvfb-run, xwininfo and python3 with libXtst (Linux)', () => undefined);
it.skip('real Windows (win-test, key installers-wp2): the PowerShell confirm / message fallbacks with hostile values — skipped: no Windows machine is reachable from this build machine', () => undefined);
