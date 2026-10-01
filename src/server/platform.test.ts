/**
 * platform.ts: the transport / process differences of spec §10 as pure helpers. Every variant is tested
 * on every OS (the platform is an argument); the real-Windows behaviour is covered by server.test.ts,
 * cli.test.ts and security.test.ts running on Windows.
 */
import path from 'node:path';
import { sha1 } from './fsutil';
import { startAgentCommand } from '../shared/shellCommands';
import { agentStartLine, deniedPortProblem, isPipePath, pipePath, reservedPort, rootKey, stopSignals, userShell, userShellQuote } from './platform';

describe('rootKey', () => {
  it('is the resolved root on POSIX (case matters)', () => {
    expect(rootKey('/home/Artist/My Synth', 'linux')).toBe('/home/Artist/My Synth');
    expect(rootKey('/home/a/../b/./c/', 'darwin')).toBe('/home/b/c');
  });

  it('folds case and separators on Windows (one folder, however it is spelled)', () => {
    const a = rootKey('C:\\Users\\Artist\\My Synth ✨', 'win32');
    expect(a).toBe('c:\\users\\artist\\my synth ✨');
    expect(rootKey('c:/users/ARTIST/my synth ✨/', 'win32')).toBe(a);
    expect(rootKey('C:\\Users\\Artist\\x\\..\\My Synth ✨', 'win32')).toBe(a);
  });
});

describe('pipePath', () => {
  it('is \\\\.\\pipe\\halugraph-<sha1(root)[0:12]> of the case-folded root', () => {
    const root = 'C:\\Users\\Artist\\My Synth ✨';
    expect(pipePath(root)).toBe(`\\\\.\\pipe\\halugraph-${sha1('c:\\users\\artist\\my synth ✨').slice(0, 12)}`);
    expect(pipePath('c:\\USERS\\artist\\my synth ✨')).toBe(pipePath(root));
    expect(pipePath('C:\\Users\\Artist\\Other')).not.toBe(pipePath(root));
    expect(pipePath(root)).toMatch(/^\\\\\.\\pipe\\halugraph-[0-9a-f]{12}$/);
  });

  it('never depends on the length of the root (no 100-byte rule for pipes)', () => {
    const long = `C:\\${'x'.repeat(300)}\\${'ü'.repeat(100)}`;
    expect(pipePath(long).length).toBe('\\\\.\\pipe\\halugraph-'.length + 12);
  });
});

describe('isPipePath', () => {
  it('recognizes local Windows named pipes in either spelling', () => {
    expect(isPipePath('\\\\.\\pipe\\halugraph-0123456789ab')).toBe(true);
    expect(isPipePath('\\\\?\\pipe\\x')).toBe(true);
    expect(isPipePath('\\\\.\\PIPE\\x')).toBe(true);
    expect(isPipePath('//./pipe/x')).toBe(true);
  });

  it('rejects files, unix sockets and remote pipes', () => {
    for (const p of ['/tmp/halugraph.sock', 'C:\\Users\\a\\util\\halugraph.sock', '\\\\server\\pipe\\x', '\\\\.\\pipe\\', '', 'pipe\\x']) {
      expect(isPipePath(p), p).toBe(false);
    }
  });
});

describe('stopSignals', () => {
  it('POSIX: SIGINT (Ctrl+C), SIGTERM (kill, service managers), SIGHUP (terminal closed)', () => {
    expect(stopSignals('linux')).toEqual(['SIGINT', 'SIGTERM', 'SIGHUP']);
    expect(stopSignals('darwin')).toEqual(['SIGINT', 'SIGTERM', 'SIGHUP']);
  });

  it('Windows: SIGINT (Ctrl+C), SIGBREAK (Ctrl+Break), SIGHUP (console window closed) — no SIGTERM, Windows never sends one', () => {
    expect(stopSignals('win32')).toEqual(['SIGINT', 'SIGBREAK', 'SIGHUP']);
  });

  it('defaults to this platform', () => {
    expect(stopSignals()).toEqual(stopSignals(process.platform));
  });
});

const CMD_ENV = { PSModulePath: 'C:\\Program Files\\WindowsPowerShell\\Modules;C:\\WINDOWS\\system32\\WindowsPowerShell\\v1.0\\Modules', USERPROFILE: 'C:\\Users\\ada', PROMPT: '$P$G' };
const PS_ENV = { ...CMD_ENV, PSModulePath: `C:\\Users\\ada\\OneDrive\\Documents\\WindowsPowerShell\\Modules;${CMD_ENV.PSModulePath}` };
const PWSH_ENV = { ...CMD_ENV, PSModulePath: `C:\\Users\\ada\\Documents\\PowerShell\\Modules;C:\\Program Files\\PowerShell\\Modules;c:\\program files\\powershell\\7\\Modules;${CMD_ENV.PSModulePath}` };
const GITBASH_ENV = { ...PS_ENV, MSYSTEM: 'MINGW64', SHELL: 'C:\\Program Files\\Git\\usr\\bin\\bash.exe' };

describe('userShell (which terminal the user started halugraph from)', () => {
  it('POSIX: always the POSIX shell', () => {
    expect(userShell('linux', GITBASH_ENV)).toBe('posix');
    expect(userShell('darwin', {})).toBe('posix');
  });

  it('Windows: Git Bash (MSYSTEM, even when started from PowerShell), PowerShell 5 / 7 (a per-user module folder in PSModulePath), else cmd', () => {
    expect(userShell('win32', GITBASH_ENV)).toBe('gitbash');
    expect(userShell('win32', PS_ENV)).toBe('powershell');
    expect(userShell('win32', PWSH_ENV)).toBe('powershell');
    expect(userShell('win32', CMD_ENV)).toBe('cmd');
    expect(userShell('win32', {})).toBe('cmd');
    // without USERPROFILE: a Documents\…PowerShell\Modules folder still gives PowerShell away
    expect(userShell('win32', { PSModulePath: 'D:\\Home\\Documents\\WindowsPowerShell\\Modules;C:\\Program Files\\WindowsPowerShell\\Modules' })).toBe('powershell');
  });
});

describe('agentStartLine (one source of truth with the UI\'s connect card: shared/shellCommands.ts)', () => {
  it('POSIX: cd <shell-quoted root> && claude (the documented line)', () => {
    expect(agentStartLine('/home/a/synth', 'linux')).toBe('Start your agent:  cd /home/a/synth && claude   then say: "Read AGENTS.md and strictly follow it."');
    expect(agentStartLine("/tmp/my project's", 'darwin')).toBe(`Start your agent:  cd '/tmp/my project'\\''s' && claude   then say: "Read AGENTS.md and strictly follow it."`);
  });

  it('Windows: the startAgentCommand of the detected shell, named — cmd: cd /d (switches the drive), PowerShell: Set-Location -LiteralPath …; claude (5.1 has no &&), Git Bash: cd /d/…', () => {
    const root = path.win32.join('D:\\', 'Art Projects', 'synth ✨');
    const say = '   then say: "Read AGENTS.md and strictly follow it."';
    expect(agentStartLine(root, 'win32', CMD_ENV)).toBe(`Start your agent (Command Prompt):  cd /d "D:\\Art Projects\\synth ✨" && claude${say}`);
    expect(agentStartLine(root, 'win32', PS_ENV)).toBe(`Start your agent (PowerShell):  Set-Location -LiteralPath 'D:\\Art Projects\\synth ✨'; claude${say}`);
    expect(agentStartLine(root, 'win32', GITBASH_ENV)).toBe(`Start your agent (Git Bash):  cd '/d/Art Projects/synth ✨' && claude${say}`);
    for (const shell of ['cmd', 'powershell', 'gitbash'] as const) {
      const env = { cmd: CMD_ENV, powershell: PS_ENV, gitbash: GITBASH_ENV }[shell];
      expect(agentStartLine(root, 'win32', env)).toContain(startAgentCommand(shell, root));
    }
  });

  it('Windows: names that break naive quoting stay literal — % (cmd), $ ` (PowerShell), \' (both), a UNC share (pushd in cmd)', () => {
    expect(agentStartLine('C:\\100%PATH%\\a', 'win32', CMD_ENV)).toContain('cd /d "C:\\100"^%"PATH"^%"\\a" && claude');
    expect(agentStartLine("C:\\it's $HOME `x", 'win32', PS_ENV)).toContain("Set-Location -LiteralPath 'C:\\it''s $HOME `x'; claude");
    expect(agentStartLine('\\\\nas\\art\\synth', 'win32', CMD_ENV)).toContain('pushd "\\\\nas\\art\\synth" && claude');
  });
});

describe('userShellQuote (an argument the user types, e.g. "Start it with:  halugraph <root>")', () => {
  it('POSIX: shell quoting when needed', () => {
    expect(userShellQuote('/home/a/synth', 'linux')).toBe('/home/a/synth');
    expect(userShellQuote('/tmp/my project ✨', 'darwin')).toBe("'/tmp/my project ✨'");
  });

  it('Windows: quoted for the detected shell — never POSIX single quotes in cmd.exe, never "…" (which expands $x) in PowerShell', () => {
    expect(userShellQuote('C:\\Users\\a\\synth', 'win32', CMD_ENV)).toBe('C:\\Users\\a\\synth');
    expect(userShellQuote('C:\\My Art\\synth ✨', 'win32', CMD_ENV)).toBe('"C:\\My Art\\synth ✨"');
    expect(userShellQuote("C:\\it's", 'win32', CMD_ENV)).toBe('"C:\\it\'s"');
    expect(userShellQuote('C:\\100%x%', 'win32', CMD_ENV)).toBe('"C:\\100"^%"x"^%""');
    expect(userShellQuote('C:\\My Art\\$synth', 'win32', PS_ENV)).toBe("'C:\\My Art\\$synth'");
    expect(userShellQuote('C:\\Users\\a\\synth', 'win32', PS_ENV)).toBe('C:\\Users\\a\\synth');
    expect(userShellQuote('C:\\My Art\\synth', 'win32', GITBASH_ENV)).toBe("'C:\\My Art\\synth'");
  });
});

describe('(M4) port errors: reservedPort / deniedPortProblem', () => {
  it('Windows: EACCES on listen means an excluded (reserved) port range — skipped by the port search; POSIX: never skipped', () => {
    expect(reservedPort('EACCES', 'win32')).toBe(true);
    for (const platform of ['linux', 'darwin'] as const) expect(reservedPort('EACCES', platform)).toBe(false);
    for (const platform of ['win32', 'linux'] as const) {
      expect(reservedPort('EADDRINUSE', platform)).toBe(false);
      expect(reservedPort(undefined, platform)).toBe(false);
    }
  });

  it('explains a denied port the platform way: Windows → netsh excluded ranges; POSIX → privileged ports', () => {
    const win = deniedPortProblem(50001, 'port', 'win32');
    expect(win.message).toBe('port 50001 is reserved by Windows (an excluded port range, e.g. for Hyper-V, WSL or Docker)');
    expect(win.hint).toMatch(/netsh interface ipv4 show excludedportrange protocol=tcp/);
    expect(win.hint).toMatch(/--port <n>/);
    const winPreview = deniedPortProblem(50001, 'preview port', 'win32');
    expect(winPreview.message).toMatch(/^preview port 50001 is reserved by Windows/);
    expect(winPreview.hint).toMatch(/--preview-port <n>/);
    const posix = deniedPortProblem(80, 'port', 'linux');
    expect(posix.message).toBe('not allowed to listen on port 80');
    expect(posix.hint).toBe('Use a port above 1024: --port 4747.');
    expect(deniedPortProblem(80, 'preview port', 'darwin')).toEqual({ message: 'not allowed to listen on preview port 80', hint: 'Use a port above 1024: --preview-port 4748.' });
  });
});
