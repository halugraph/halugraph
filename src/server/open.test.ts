import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { browserCommand, cmdEscape, isWsl, openBrowser, splitCommandLine, type OpenDeps } from './open';

const URL_ = 'http://127.0.0.1:4747/';

function deps(extra: Partial<OpenDeps> = {}): OpenDeps {
  return { platform: 'linux', env: {}, readFile: () => 'Linux version 6.1.0 (gcc)', which: () => false, ...extra };
}

describe('browserCommand', () => {
  it('Linux → xdg-open', () => {
    expect(browserCommand(URL_, deps())).toEqual({ command: 'xdg-open', args: [URL_] });
  });

  it('macOS → open', () => {
    expect(browserCommand(URL_, deps({ platform: 'darwin' }))).toEqual({ command: 'open', args: [URL_] });
  });

  it('Windows → cmd /c start "" <url>, passed verbatim (Node would otherwise escape "" into \\"\\")', () => {
    expect(browserCommand(URL_, deps({ platform: 'win32' }))).toEqual({ command: 'cmd', args: ['/c', 'start', '""', URL_], windowsVerbatimArguments: true });
  });

  it('cmd.exe metacharacters in the URL are escaped', () => {
    const url = 'http://127.0.0.1:4747/?a=1&b=<2>|^';
    expect(browserCommand(url, deps({ platform: 'win32' }))?.args[3]).toBe('http://127.0.0.1:4747/?a=1^&b=^<2^>^|^^');
  });

  it('(M4) a % in the URL can never expand an environment variable (%NAME% → %^NAME%^)', () => {
    expect(cmdEscape('http://h/%PATH%/a%20b')).toBe('http://h/%^PATH%^/a%^20b');
    expect(browserCommand('http://h/?q=%USERNAME%', deps({ platform: 'win32' }))?.args[3]).toBe('http://h/?q=%^USERNAME%^');
  });

  // Windows only: runs the real cmd.exe; the escaping itself is checked on every OS above
  it.runIf(process.platform === 'win32')('(M4, Windows) the real cmd.exe reads each escaped URL back verbatim (echo in place of start)', () => {
    const urls = [
      'http://127.0.0.1:4747/',
      'http://127.0.0.1:4747/?a=1&b=2|3<4>5^6',
      'http://127.0.0.1:4747/%PATH%/%USERNAME%/x%20y%',
      'http://[::1]:4747/preview/a(1)/b;c,d=e!f',
    ];
    for (const url of urls) {
      const r = spawnSync('cmd', ['/d', '/c', 'echo', cmdEscape(url)], { windowsVerbatimArguments: true, encoding: 'utf8', windowsHide: true });
      expect(r.stdout.replace(/\r?\n$/, ''), url).toBe(url);
    }
  });

  describe('WSL', () => {
    const wsl = deps({ readFile: () => 'Linux version 5.15.90.1-microsoft-standard-WSL2', exists: () => false });

    it('prefers wslview when installed', () => {
      expect(browserCommand(URL_, { ...wsl, which: (c) => c === 'wslview' })).toEqual({ command: 'wslview', args: [URL_] });
    });

    it('else cmd.exe /c start <url> — no "" title: WSL interop would escape it into \\"\\" and break start', () => {
      expect(browserCommand(URL_, { ...wsl, which: (c) => c === 'cmd.exe' })).toEqual({ command: 'cmd.exe', args: ['/c', 'start', URL_] });
      expect(browserCommand(URL_, { ...deps({ readFile: () => 'Linux version 4.4.0-19041-Microsoft' }), which: (c) => c === 'cmd.exe' })?.command).toBe('cmd.exe');
    });

    it('finds cmd.exe on the C: drive mount when the Windows PATH is not appended', () => {
      const cmd = '/mnt/c/Windows/System32/cmd.exe';
      expect(browserCommand(URL_, { ...wsl, exists: (f) => f === cmd })).toEqual({ command: cmd, args: ['/c', 'start', URL_] });
    });

    it('falls back to xdg-open when no Windows side is reachable', () => {
      expect(browserCommand(URL_, wsl)).toEqual({ command: 'xdg-open', args: [URL_] });
    });
  });

  it('$BROWSER wins everywhere; arguments and %s are supported', () => {
    expect(browserCommand(URL_, deps({ env: { BROWSER: 'firefox' } }))).toEqual({ command: 'firefox', args: [URL_] });
    expect(browserCommand(URL_, deps({ platform: 'darwin', env: { BROWSER: 'chromium --new-window' } }))).toEqual({ command: 'chromium', args: ['--new-window', URL_] });
    expect(browserCommand(URL_, deps({ env: { BROWSER: 'w3m %s' } }))).toEqual({ command: 'w3m', args: [URL_] });
    expect(browserCommand(URL_, deps({ env: { BROWSER: 'first:second' } }))?.command).toBe('first');
    expect(browserCommand(URL_, deps({ env: { BROWSER: '   ' } }))?.command).toBe('xdg-open');
  });

  it('(M4) Windows $BROWSER: ";" separates the list (":" belongs to the drive), a quoted path may contain spaces', () => {
    const win = (BROWSER: string) => browserCommand(URL_, deps({ platform: 'win32', env: { BROWSER } }));
    expect(win('C:\\Tools\\ff.exe;D:\\other.exe')).toEqual({ command: 'C:\\Tools\\ff.exe', args: [URL_] });
    expect(win('"C:\\Program Files\\Mozilla Firefox\\firefox.exe" -new-window %s')).toEqual({ command: 'C:\\Program Files\\Mozilla Firefox\\firefox.exe', args: ['-new-window', URL_] });
    expect(browserCommand(URL_, deps({ env: { BROWSER: '"/opt/My Browser/run" --x' } }))).toEqual({ command: '/opt/My Browser/run', args: ['--x', URL_] });
  });

  it('splitCommandLine: whitespace separates, double quotes group, adjacent pieces join', () => {
    expect(splitCommandLine('  a  b\tc ')).toEqual(['a', 'b', 'c']);
    expect(splitCommandLine('"C:\\Program Files\\x.exe" --flag "two words"')).toEqual(['C:\\Program Files\\x.exe', '--flag', 'two words']);
    expect(splitCommandLine('pre"fix x"post y')).toEqual(['prefix xpost', 'y']);
    expect(splitCommandLine('""')).toEqual(['']);
    expect(splitCommandLine('')).toEqual([]);
  });

  it('unknown platforms without $BROWSER → null', () => {
    expect(browserCommand(URL_, deps({ platform: 'aix' }))).toBeNull();
  });

  it('isWsl reads /proc/version case-insensitively and tolerates a missing file', () => {
    expect(isWsl(deps({ readFile: () => 'microsoft' }))).toBe(true);
    expect(isWsl(deps({ readFile: () => null }))).toBe(false);
    expect(isWsl(deps({ platform: 'darwin', readFile: () => 'microsoft' }))).toBe(false);
  });
});

describe('openBrowser', () => {
  function fakeChild() {
    const child = new EventEmitter() as EventEmitter & { unref: () => void };
    child.unref = vi.fn();
    return child;
  }

  it('spawns the command detached and unref’d', () => {
    const child = fakeChild();
    const spawn = vi.fn(() => child);
    expect(openBrowser(URL_, deps({ spawn }))).toBe(true);
    expect(spawn).toHaveBeenCalledWith('xdg-open', [URL_], { windowsVerbatimArguments: false });
    expect(child.unref).toHaveBeenCalled();
    child.emit('error', new Error('ENOENT')); // silent
  });

  it('passes windowsVerbatimArguments for cmd on Windows', () => {
    const spawn = vi.fn(() => fakeChild());
    openBrowser(URL_, deps({ platform: 'win32', spawn }));
    expect(spawn).toHaveBeenCalledWith('cmd', ['/c', 'start', '""', URL_], { windowsVerbatimArguments: true });
  });

  it('is silent when spawning throws or nothing fits', () => {
    expect(openBrowser(URL_, deps({ spawn: () => { throw new Error('boom'); } }))).toBe(false);
    expect(openBrowser(URL_, deps({ platform: 'aix' }))).toBe(false);
  });

  it('really spawning a missing command does not throw', async () => {
    expect(() => openBrowser(URL_, { platform: 'linux', env: { BROWSER: 'definitely-not-a-browser-xyz' } })).not.toThrow();
    await new Promise((r) => setTimeout(r, 50));
  });
});
