import {
  SHELL_INFO,
  WINDOWS_SHELLS,
  cdCommand,
  isWindowsPath,
  joinNativePath,
  osFamilyOf,
  quoteCmd,
  quotePosix,
  quotePowerShell,
  shellsFor,
  startAgentCommand,
  toGitBashPath,
} from './shellCommands';

describe('osFamilyOf', () => {
  it('trusts the server platform (ProjectInfo.platform)', () => {
    expect(osFamilyOf({ platform: 'win32', root: '/home/x' })).toBe('windows');
    expect(osFamilyOf({ platform: 'linux', root: 'C:\\x' })).toBe('posix');
    expect(osFamilyOf({ platform: 'darwin' }, 'Win32')).toBe('posix');
    expect(osFamilyOf({ platform: 'freebsd' })).toBe('posix');
  });

  it('without a platform (older server): a drive or UNC root means Windows', () => {
    expect(osFamilyOf({ root: 'C:\\Users\\Ada\\synth' })).toBe('windows');
    expect(osFamilyOf({ root: 'd:/work' })).toBe('windows');
    expect(osFamilyOf({ root: '\\\\nas\\share\\synth' })).toBe('windows');
    expect(osFamilyOf({ root: '/home/ada' }, 'Win32')).toBe('posix');
  });

  it('without platform and root: the browser guess, else POSIX', () => {
    expect(osFamilyOf(undefined, 'Win32')).toBe('windows');
    expect(osFamilyOf(null, 'Windows')).toBe('windows');
    expect(osFamilyOf({}, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('windows');
    expect(osFamilyOf(undefined, 'MacIntel')).toBe('posix');
    expect(osFamilyOf(undefined, 'darwin-win')).toBe('posix'); // "win" inside a word is not Windows
    expect(osFamilyOf(undefined, '')).toBe('posix');
    expect(osFamilyOf(undefined)).toBe('posix');
  });

  it('lists the shells of each family', () => {
    expect(shellsFor('posix')).toEqual(['posix']);
    expect(shellsFor('windows')).toEqual(WINDOWS_SHELLS);
    expect(WINDOWS_SHELLS).toEqual(['powershell', 'cmd', 'gitbash']);
    expect(SHELL_INFO.cmd.prompt).toBe('>');
    expect(SHELL_INFO.powershell.prompt).toBe('PS>');
    expect(SHELL_INFO.gitbash.prompt).toBe('$');
  });
});

describe('isWindowsPath / toGitBashPath', () => {
  it.each([
    ['C:\\Users\\Ada', '/c/Users/Ada'],
    ['C:\\', '/c/'],
    ['c:', '/c/'],
    ['D:/work/my synth', '/d/work/my synth'],
    ['E:\\Música\\日本', '/e/Música/日本'],
    ['\\\\nas\\share\\synth', '//nas/share/synth'],
  ])('%j → %j', (win, bash) => {
    expect(isWindowsPath(win)).toBe(true);
    expect(toGitBashPath(win)).toBe(bash);
  });

  it('leaves POSIX paths alone', () => {
    expect(isWindowsPath('/home/ada')).toBe(false);
    expect(isWindowsPath('relative\\x')).toBe(false);
    expect(toGitBashPath('/c/Users/Ada')).toBe('/c/Users/Ada');
  });
});

describe('quotePosix (bash, zsh, Git Bash)', () => {
  it.each([
    ['/home/ada/synth_2', '/home/ada/synth_2'],
    ['/tmp/my project', "'/tmp/my project'"],
    ["/tmp/it's", "'/tmp/it'\\''s'"],
    ['/tmp/a&b;c|d', "'/tmp/a&b;c|d'"],
    ['/tmp/$HOME`x`!', "'/tmp/$HOME`x`!'"],
    ['/tmp/ünï ✨', "'/tmp/ünï ✨'"],
    ['/tmp/100%', '/tmp/100%'],
    ['~/x', "'~/x'"],
    ['', "''"],
  ])('%j → %s', (input, out) => {
    expect(quotePosix(input)).toBe(out);
  });
});

describe('quoteCmd (cmd.exe)', () => {
  it.each([
    ['C:\\Users\\Ada', '"C:\\Users\\Ada"'],
    ['C:\\my synth & co', '"C:\\my synth & co"'],
    ["C:\\it's (1) ^x !y", `"C:\\it's (1) ^x !y"`],
    ['C:\\Música\\日本', '"C:\\Música\\日本"'],
    // %VAR% expands even inside quotes: each % stands outside the quotes, escaped with ^
    ['C:\\100%', '"C:\\100"^%""'],
    ['C:\\%USERNAME%\\x', '"C:\\"^%"USERNAME"^%"\\x"'],
  ])('%j → %s', (input, out) => {
    expect(quoteCmd(input)).toBe(out);
  });
});

describe('quotePowerShell', () => {
  it.each([
    ['C:\\Users\\Ada', "'C:\\Users\\Ada'"],
    ["C:\\it's", "'C:\\it''s'"],
    ['C:\\$env:x `n & %P%; (1)', "'C:\\$env:x `n & %P%; (1)'"],
    // PowerShell also ends a single-quoted string at typographic single quotes: double them too
    ['C:\\Ada’s ‘x’ ‚y‛', "'C:\\Ada’’s ‘‘x’’ ‚‚y‛‛'"],
    ['C:\\Música\\日本', "'C:\\Música\\日本'"],
  ])('%j → %s', (input, out) => {
    expect(quotePowerShell(input)).toBe(out);
  });
});

describe('cdCommand / startAgentCommand', () => {
  const root = 'C:\\Users\\Ada\\my synth';

  it('POSIX', () => {
    expect(cdCommand('posix', '/home/ada/my synth')).toBe("cd '/home/ada/my synth'");
    expect(startAgentCommand('posix', '/home/ada/p')).toBe('cd /home/ada/p && claude');
  });

  it('Git Bash: the /c/… form, single-quoted', () => {
    expect(cdCommand('gitbash', root)).toBe("cd '/c/Users/Ada/my synth'");
    expect(startAgentCommand('gitbash', root)).toBe("cd '/c/Users/Ada/my synth' && claude");
    expect(cdCommand('gitbash', '\\\\nas\\share\\p')).toBe('cd //nas/share/p');
  });

  it('cmd: cd /d (changes the drive too); pushd for UNC folders (cmd cannot cd there)', () => {
    expect(cdCommand('cmd', root)).toBe('cd /d "C:\\Users\\Ada\\my synth"');
    expect(startAgentCommand('cmd', root)).toBe('cd /d "C:\\Users\\Ada\\my synth" && claude');
    expect(cdCommand('cmd', '\\\\nas\\share\\p')).toBe('pushd "\\\\nas\\share\\p"');
  });

  it('PowerShell: Set-Location -LiteralPath (no wildcards), `;` (Windows PowerShell 5 has no &&)', () => {
    expect(cdCommand('powershell', root)).toBe("Set-Location -LiteralPath 'C:\\Users\\Ada\\my synth'");
    expect(startAgentCommand('powershell', root)).toBe("Set-Location -LiteralPath 'C:\\Users\\Ada\\my synth'; claude");
    expect(cdCommand('powershell', 'C:\\[x]')).toBe("Set-Location -LiteralPath 'C:\\[x]'");
  });

  it('without a root it is just the program; another program can be given', () => {
    for (const s of ['posix', 'gitbash', 'cmd', 'powershell'] as const) {
      expect(startAgentCommand(s, undefined)).toBe('claude');
      expect(startAgentCommand(s, '')).toBe('claude');
    }
    expect(startAgentCommand('cmd', 'C:\\p', 'node probe.js')).toBe('cd /d "C:\\p" && node probe.js');
  });
});

describe('joinNativePath', () => {
  it('uses the separator of the server OS', () => {
    expect(joinNativePath('posix', '/home/ada/my synth', 'agents', 'compiles', 'x')).toBe('/home/ada/my synth/agents/compiles/x');
    expect(joinNativePath('posix', '/home/ada/p/', 'x')).toBe('/home/ada/p/x');
    expect(joinNativePath('posix', '/', 'x')).toBe('/x');
    expect(joinNativePath('windows', 'C:\\Users\\Ada\\synth', 'agents', 'compiles', 'x')).toBe('C:\\Users\\Ada\\synth\\agents\\compiles\\x');
    expect(joinNativePath('windows', 'C:\\', 'x')).toBe('C:\\x');
    expect(joinNativePath('windows', 'C:/Users/Ada/', 'a/b')).toBe('C:\\Users\\Ada\\a\\b');
    expect(joinNativePath('windows', '\\\\nas\\share\\', 'x')).toBe('\\\\nas\\share\\x');
  });
});
