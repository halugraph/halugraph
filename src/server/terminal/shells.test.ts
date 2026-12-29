/**
 * Shell resolution (spec §11) for every platform on every OS (the system is injected), plus the real
 * lookup on this machine.
 */
import path from 'node:path';
import { isStoreError } from '../paths';
import { CLAUDE_SYNC_PLUGINS_VAR, availableShells, currentShellSystem, findGitBash, resolveShell, terminalEnv, which, type ShellSystem } from './shells';

const WIN = process.platform === 'win32';

function posix(files: string[], env: NodeJS.ProcessEnv = {}): ShellSystem {
  return { platform: 'linux', env: { PATH: '/usr/local/bin:/usr/bin:/bin', ...env }, exists: (f) => files.includes(f) };
}

function win(files: string[], env: NodeJS.ProcessEnv = {}): ShellSystem {
  const lower = files.map((f) => f.toLowerCase());
  return {
    platform: 'win32',
    env: { Path: 'C:\\Windows\\System32;C:\\Program Files\\Git\\cmd', PATHEXT: '.COM;.EXE;.BAT;.CMD', SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\system32\\cmd.exe', ProgramFiles: 'C:\\Program Files', ...env },
    exists: (f) => lower.includes(f.toLowerCase()),
  };
}

function status(fn: () => unknown): number | null {
  try {
    fn();
    return null;
  } catch (err) {
    return isStoreError(err) ? err.status : -1;
  }
}

describe('POSIX', () => {
  it('default: $SHELL as a login shell, named after the program', () => {
    expect(resolveShell(undefined, posix(['/bin/sh', '/usr/bin/zsh'], { SHELL: '/usr/bin/zsh' }))).toEqual({ kind: 'zsh', file: '/usr/bin/zsh', args: ['-l'], title: 'zsh' });
    expect(resolveShell('default', posix(['/bin/sh', '/bin/bash'], { SHELL: '/bin/bash' }))).toMatchObject({ kind: 'bash', file: '/bin/bash' });
  });

  it('default: an unknown program keeps the kind "default" (fish)', () => {
    expect(resolveShell(undefined, posix(['/bin/sh', '/usr/bin/fish'], { SHELL: '/usr/bin/fish' }))).toEqual({ kind: 'default', file: '/usr/bin/fish', args: ['-l'], title: 'fish' });
  });

  it('default: /bin/sh when $SHELL is unset, relative or missing', () => {
    for (const SHELL of [undefined, 'zsh', '/nonexistent/zsh', '']) {
      expect(resolveShell(undefined, posix(['/bin/sh'], { SHELL })), String(SHELL)).toEqual({ kind: 'sh', file: '/bin/sh', args: ['-l'], title: 'sh' });
    }
  });

  it('default without any shell → 400', () => {
    expect(status(() => resolveShell(undefined, posix([])))).toBe(400);
  });

  it('bash / zsh / sh / pwsh from PATH', () => {
    const sys = posix(['/bin/sh', '/usr/bin/bash', '/usr/local/bin/pwsh']);
    expect(resolveShell('bash', sys)).toEqual({ kind: 'bash', file: '/usr/bin/bash', args: ['-l'], title: 'bash' });
    expect(resolveShell('sh', sys)).toMatchObject({ kind: 'sh', file: '/bin/sh' });
    expect(resolveShell('pwsh', sys)).toEqual({ kind: 'pwsh', file: '/usr/local/bin/pwsh', args: ['-NoLogo'], title: 'PowerShell 7' });
    expect(status(() => resolveShell('zsh', sys))).toBe(400);
  });

  it('Windows kinds → 400 naming the available ones', () => {
    const sys = posix(['/bin/sh', '/usr/bin/bash']);
    for (const k of ['gitbash', 'cmd', 'powershell'] as const) {
      let msg = '';
      try {
        resolveShell(k, sys);
      } catch (e) {
        msg = `${(e as Error).message} ${(e as { hint?: string }).hint}`;
      }
      expect(msg).toContain(`the shell "${k}" is not available`);
      expect(msg).toContain('Available here: bash, sh');
    }
    expect(availableShells(sys)).toEqual(['bash', 'sh']);
  });

  it('unknown kind → 400', () => {
    expect(status(() => resolveShell('fish' as never, posix(['/bin/sh'])))).toBe(400);
    expect(status(() => resolveShell('__proto__' as never, posix(['/bin/sh'])))).toBe(400);
  });
});

describe('Windows', () => {
  const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';
  const PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const CMD = 'C:\\Windows\\system32\\cmd.exe';

  it('default: Git Bash (login, CHERE_INVOKING keeps the project folder)', () => {
    expect(resolveShell(undefined, win([GIT_BASH, PS, CMD]))).toEqual({ kind: 'gitbash', file: GIT_BASH, args: ['--login', '-i'], title: 'Git Bash', env: { CHERE_INVOKING: '1' } });
  });

  it('default without Git: Windows PowerShell; without that: cmd', () => {
    expect(resolveShell(undefined, win([PS, CMD]))).toEqual({ kind: 'powershell', file: PS, args: ['-NoLogo'], title: 'PowerShell' });
    expect(resolveShell(undefined, win([CMD]))).toEqual({ kind: 'cmd', file: CMD, args: [], title: 'Command Prompt' });
  });

  it('"bash" means Git Bash — never the bash.exe on PATH (WSL)', () => {
    const sys = win(['C:\\Windows\\System32\\bash.exe', PS, CMD]);
    expect(status(() => resolveShell('bash', sys))).toBe(400);
    expect(resolveShell('bash', win([GIT_BASH, 'C:\\Windows\\System32\\bash.exe']))).toMatchObject({ kind: 'gitbash', file: GIT_BASH });
  });

  it('Git Bash in other places: ProgramW6432, LOCALAPPDATA, next to git.exe on PATH', () => {
    const d = 'D:\\Tools\\Git\\bin\\bash.exe';
    expect(findGitBash(win(['C:\\Users\\a\\AppData\\Local\\Programs\\Git\\bin\\bash.exe'], { LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local', ProgramFiles: 'C:\\X' }))).toBe('C:\\Users\\a\\AppData\\Local\\Programs\\Git\\bin\\bash.exe');
    expect(findGitBash(win(['E:\\PF\\Git\\bin\\bash.exe'], { ProgramFiles: 'C:\\X', ProgramW6432: 'E:\\PF' }))).toBe('E:\\PF\\Git\\bin\\bash.exe');
    for (const gitDir of ['D:\\Tools\\Git\\cmd', 'D:\\Tools\\Git\\bin', 'D:\\Tools\\Git\\mingw64\\bin']) {
      const sys = win([d, `${gitDir}\\git.exe`], { Path: `C:\\Windows\\System32;${gitDir}`, ProgramFiles: 'C:\\X' });
      expect(findGitBash(sys), gitDir).toBe(d);
    }
    expect(findGitBash(win([], { ProgramFiles: 'C:\\X' }))).toBeNull();
    expect(findGitBash(posix(['/usr/bin/bash']))).toBeNull();
  });

  it('cmd: %ComSpec%, else System32; pwsh from PATH; PATH / PATHEXT lookups ignore case', () => {
    expect(resolveShell('cmd', win([CMD]))).toMatchObject({ kind: 'cmd', file: CMD });
    expect(resolveShell('cmd', win(['C:\\Windows\\System32\\cmd.exe'], { ComSpec: 'Z:\\gone.exe' }))).toMatchObject({ file: 'C:\\Windows\\System32\\cmd.exe' });
    const pwsh = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
    const sys = win([pwsh], { Path: 'C:\\Windows\\System32;"C:\\Program Files\\PowerShell\\7"', PATHEXT: '.COM;.EXE' });
    expect(resolveShell('pwsh', sys)).toEqual({ kind: 'pwsh', file: pwsh, args: ['-NoLogo'], title: 'PowerShell 7' });
    expect(which('pwsh', sys)).toBe(pwsh);
    expect(which('pwsh.exe', sys)).toBe(pwsh);
    expect(status(() => resolveShell('zsh', win([CMD])))).toBe(400);
    expect(status(() => resolveShell('sh', win([CMD])))).toBe(400);
  });

  it('availableShells', () => {
    expect(availableShells(win([GIT_BASH, PS, CMD]))).toEqual(['gitbash', 'cmd', 'powershell']);
  });
});

describe('terminalEnv', () => {
  const sh = { kind: 'sh' as const, file: '/bin/sh', args: ['-l'], title: 'sh' };
  it('adds the halugraph variables and TERM; keeps the rest', () => {
    const env = terminalEnv({ PATH: '/bin', LANG: 'de_DE.UTF-8', TERM: 'dumb', HALUGRAPH_E2E_ORPHAN_RM: '/tmp/x', HALUGRAPH_TERMINAL: 't9-outer' }, sh, { url: 'http://127.0.0.1:1/', root: '/p' }, 'linux');
    expect(env).toEqual({ PATH: '/bin', LANG: 'de_DE.UTF-8', TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'halugraph', HALUGRAPH_URL: 'http://127.0.0.1:1/', HALUGRAPH_ROOT: '/p', CLAUDE_CODE_SYNC_PLUGIN_INSTALL: '1' });
  });
  it('POSIX without a locale → LANG=C.UTF-8; LC_ALL / LC_CTYPE count as a locale; never on Windows', () => {
    expect(terminalEnv({}, sh, { url: 'u', root: 'r' }, 'linux').LANG).toBe('C.UTF-8');
    expect(terminalEnv({ LC_ALL: 'C' }, sh, { url: 'u', root: 'r' }, 'linux').LANG).toBeUndefined();
    expect(terminalEnv({ LC_CTYPE: 'en_US.UTF-8' }, sh, { url: 'u', root: 'r' }, 'darwin').LANG).toBeUndefined();
    expect(terminalEnv({}, sh, { url: 'u', root: 'r' }, 'win32').LANG).toBeUndefined();
  });
  it("the shell's own variables win", () => {
    const env = terminalEnv({ CHERE_INVOKING: '0' }, { ...sh, env: { CHERE_INVOKING: '1' } }, { url: 'u', root: 'r' }, 'win32', () => false);
    expect(env.CHERE_INVOKING).toBe('1');
  });

  describe('(plugins) CLAUDE_CODE_SYNC_PLUGIN_INSTALL: Claude Code loads the project\'s enabled plugins at start (spec §11.2, §2.1)', () => {
    const vars = { url: 'u', root: 'r' };
    const ps = { kind: 'powershell' as const, file: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', args: ['-NoLogo'], title: 'PowerShell' };
    const gitbash = { kind: 'gitbash' as const, file: 'C:\\Program Files\\Git\\bin\\bash.exe', args: ['--login', '-i'], title: 'Git Bash', env: { CHERE_INVOKING: '1' } };

    it('is the variable Claude Code reads', () => {
      expect(CLAUDE_SYNC_PLUGINS_VAR).toBe('CLAUDE_CODE_SYNC_PLUGIN_INSTALL');
    });

    it('is set to "1" in every terminal, on every platform and in every shell', () => {
      for (const platform of ['linux', 'darwin', 'win32'] as const) {
        for (const shell of [sh, ps, gitbash]) expect(terminalEnv({ PATH: '/bin' }, shell, vars, platform, () => false).CLAUDE_CODE_SYNC_PLUGIN_INSTALL, `${platform} ${shell.kind}`).toBe('1');
      }
    });

    it('keeps a value the server\'s environment has — any value, the empty one included (a user turns it off by starting halugraph with CLAUDE_CODE_SYNC_PLUGIN_INSTALL=)', () => {
      for (const platform of ['linux', 'win32'] as const) {
        for (const value of ['0', '', 'false', '1']) {
          const env = terminalEnv({ PATH: '/bin', CLAUDE_CODE_SYNC_PLUGIN_INSTALL: value }, sh, vars, platform, () => false);
          expect(env.CLAUDE_CODE_SYNC_PLUGIN_INSTALL, `${platform} ${JSON.stringify(value)}`).toBe(value);
        }
      }
    });

    it('an unset entry (undefined) counts as absent', () => {
      expect(terminalEnv({ CLAUDE_CODE_SYNC_PLUGIN_INSTALL: undefined }, sh, vars, 'linux').CLAUDE_CODE_SYNC_PLUGIN_INSTALL).toBe('1');
    });

    it('Windows: another spelling of the name is the same variable (kept, no second one); POSIX names are case-sensitive', () => {
      const win = terminalEnv({ Path: 'C:\\Windows', Claude_Code_Sync_Plugin_Install: '0' }, ps, vars, 'win32', () => false);
      expect(win.Claude_Code_Sync_Plugin_Install).toBe('0');
      expect('CLAUDE_CODE_SYNC_PLUGIN_INSTALL' in win).toBe(false);
      const linux = terminalEnv({ PATH: '/bin', claude_code_sync_plugin_install: '0' }, sh, vars, 'linux');
      expect(linux.claude_code_sync_plugin_install).toBe('0');
      expect(linux.CLAUDE_CODE_SYNC_PLUGIN_INSTALL).toBe('1');
    });

    it("a shell's own variables win", () => {
      expect(terminalEnv({}, { ...sh, env: { CLAUDE_CODE_SYNC_PLUGIN_INSTALL: '0' } }, vars, 'linux').CLAUDE_CODE_SYNC_PLUGIN_INSTALL).toBe('0');
    });

    it('never changes its argument', () => {
      const base = { PATH: '/bin' };
      terminalEnv(base, sh, vars, 'linux');
      expect(base).toEqual({ PATH: '/bin' });
    });
  });

  describe('(OpenCode) OPENCODE_GIT_BASH_PATH on Windows (spec §10, §11.2)', () => {
    const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';
    const ps = { kind: 'powershell' as const, file: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', args: ['-NoLogo'], title: 'PowerShell' };
    const gitbash = { kind: 'gitbash' as const, file: 'D:\\Tools\\Git\\bin\\bash.exe', args: ['--login', '-i'], title: 'Git Bash', env: { CHERE_INVOKING: '1' } };
    const winEnv = { Path: 'C:\\Windows\\System32;C:\\Program Files\\Git\\cmd', ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows' };
    const vars = { url: 'u', root: 'r' };
    const has = (...files: string[]) => (f: string) => files.map((x) => x.toLowerCase()).includes(f.toLowerCase());

    it('is set to the Git Bash halugraph finds — in every session shell (OpenCode may run in PowerShell or cmd too)', () => {
      expect(terminalEnv(winEnv, ps, vars, 'win32', has(GIT_BASH)).OPENCODE_GIT_BASH_PATH).toBe(GIT_BASH);
      expect(terminalEnv(winEnv, { ...ps, kind: 'cmd', file: 'C:\\Windows\\System32\\cmd.exe' }, vars, 'win32', has(GIT_BASH)).OPENCODE_GIT_BASH_PATH).toBe(GIT_BASH);
      // next to the git on PATH (a Scoop-style folder): findGitBash's rules
      const scoopBash = 'C:\\Users\\a\\scoop\\apps\\git\\current\\bin\\bash.exe';
      const scoop = { Path: 'C:\\Users\\a\\scoop\\apps\\git\\current\\cmd', ProgramFiles: 'C:\\X' };
      expect(terminalEnv(scoop, ps, vars, 'win32', has(scoopBash, 'C:\\Users\\a\\scoop\\apps\\git\\current\\cmd\\git.exe')).OPENCODE_GIT_BASH_PATH).toBe(scoopBash);
    });

    it('a Git Bash session uses its own bash.exe', () => {
      expect(terminalEnv(winEnv, gitbash, vars, 'win32', () => false).OPENCODE_GIT_BASH_PATH).toBe(gitbash.file);
    });

    it('keeps a value the environment already has (any spelling of the name on Windows)', () => {
      expect(terminalEnv({ ...winEnv, OPENCODE_GIT_BASH_PATH: 'E:\\mine\\bash.exe' }, ps, vars, 'win32', has(GIT_BASH)).OPENCODE_GIT_BASH_PATH).toBe('E:\\mine\\bash.exe');
      const env = terminalEnv({ ...winEnv, OpenCode_Git_Bash_Path: 'E:\\mine\\bash.exe' }, gitbash, vars, 'win32', has(GIT_BASH));
      expect(env.OpenCode_Git_Bash_Path).toBe('E:\\mine\\bash.exe');
      expect(env.OPENCODE_GIT_BASH_PATH).toBeUndefined();
    });

    it('sets nothing when no Git Bash is found, and nothing on Linux / macOS', () => {
      expect('OPENCODE_GIT_BASH_PATH' in terminalEnv(winEnv, ps, vars, 'win32', () => false)).toBe(false);
      for (const platform of ['linux', 'darwin'] as const) {
        expect('OPENCODE_GIT_BASH_PATH' in terminalEnv({ ...winEnv, PATH: '/bin' }, sh, vars, platform, () => true), platform).toBe(false);
      }
    });

    it.runIf(WIN)('(Windows) with the real files: the Git Bash of this machine', () => {
      const shell = resolveShell('powershell', currentShellSystem());
      expect(terminalEnv({ ...process.env, OPENCODE_GIT_BASH_PATH: undefined }, shell, vars).OPENCODE_GIT_BASH_PATH).toBe(findGitBash(currentShellSystem()));
    });

    it.skipIf(WIN)('(POSIX; the Windows check is above) with the real files: never set here', () => {
      expect('OPENCODE_GIT_BASH_PATH' in terminalEnv({ PATH: process.env.PATH }, sh, vars)).toBe(false);
    });
  });
});

describe('this machine', () => {
  it('resolves the default shell to an existing program', () => {
    const shell = resolveShell(undefined, currentShellSystem());
    expect(path.isAbsolute(shell.file)).toBe(true);
    if (WIN) expect(['gitbash', 'powershell', 'cmd']).toContain(shell.kind);
  });
  it.runIf(WIN)('Windows: finds Git Bash (Git for Windows is required by halugraph)', () => {
    expect(findGitBash(currentShellSystem())).toMatch(/\\bin\\bash\.exe$/i);
  });
});
