/**
 * The pure helpers of scripts/win-test.mjs (running commands on real Windows from WSL). The WSL-only
 * parts (rsync, cmd.exe) are exercised by using the script, not here.
 */
// @ts-expect-error — plain .mjs dev script without type declarations
import { CMD_EXE, GIT_BASH, checkoutName, commandScript, gitBashPath, parseArgs, quoteArg } from './win-test.mjs';

describe('parseArgs', () => {
  it('defaults: cmd shell, sync, no key; a single word after -- is the command line verbatim', () => {
    expect(parseArgs(['--', 'npx vitest run "a b"'])).toMatchObject({ key: '', shell: 'cmd', sync: true, playwright: false, command: 'npx vitest run "a b"' });
  });

  it('several words after -- are quoted for the shell', () => {
    expect(parseArgs(['--key', 'k1', '--', 'python', '-c', 'print("a & b")']).command).toBe('python -c "print(""a & b"")"');
    expect(parseArgs(['--shell', 'bash', '--', 'echo', "it's"]).command).toBe(`echo 'it'\\''s'`);
  });

  it('flags', () => {
    expect(parseArgs(['--no-sync', '--playwright', '--shell', 'bash', '--', 'x'])).toMatchObject({ sync: false, playwright: true, shell: 'bash' });
  });

  it('rejects unknown options, bad shells and unsafe keys', () => {
    expect(() => parseArgs(['--nope', '--', 'x'])).toThrow(/unknown option/);
    expect(() => parseArgs(['--shell', 'pwsh', '--', 'x'])).toThrow(/--shell/);
    for (const key of ['a b', '../x', 'x;y', '', 'a'.repeat(41)]) {
      if (key === '') continue;
      expect(() => parseArgs(['--key', key, '--', 'x']), key).toThrow(/--key/);
    }
  });
});

describe('quoteArg', () => {
  it('leaves safe words alone', () => {
    expect(quoteArg('cmd', 'src/server')).toBe('src/server');
    expect(quoteArg('cmd', 'C:\\x\\y')).toBe('C:\\x\\y');
    expect(quoteArg('bash', '--project=node')).toBe('--project=node');
  });
  it('cmd: double quotes, inner quotes doubled (keeps quote parity: & | < > stay literal)', () => {
    expect(quoteArg('cmd', 'a b')).toBe('"a b"');
    expect(quoteArg('cmd', 'say "hi" & | <x>')).toBe('"say ""hi"" & | <x>"');
    expect(quoteArg('cmd', '')).toBe('""');
  });
  it('bash: single quotes', () => {
    expect(quoteArg('bash', 'a b')).toBe("'a b'");
    expect(quoteArg('bash', "it's $HOME")).toBe(`'it'\\''s $HOME'`);
  });
});

describe('paths and scripts', () => {
  it('checkoutName', () => {
    expect(checkoutName('')).toBe('halugraph-win');
    expect(checkoutName('server')).toBe('halugraph-win-server');
  });

  it('gitBashPath', () => {
    expect(gitBashPath('C:\\Users\\me\\halugraph-win')).toBe('/c/Users/me/halugraph-win');
    expect(gitBashPath('D:/a b/c')).toBe('/d/a b/c');
    expect(() => gitBashPath('\\\\server\\share')).toThrow(/drive path/);
  });

  it('cmd: a CRLF batch file that cds to its own folder and keeps the exit code', () => {
    const s = commandScript('cmd', 'C:\\Users\\me\\hlg win', 'npm test & echo "x"');
    expect(s.file).toBe('.win-test-run.cmd');
    expect(s.body).toBe('@echo off\r\ncd /d "%~dp0"\r\nnpm test & echo "x"\r\nexit /b %ERRORLEVEL%\r\n');
    expect(s.argv).toEqual([CMD_EXE, ['/d', '/c', 'C:\\Users\\me\\hlg win\\.win-test-run.cmd']]);
  });

  it('bash: a login Git Bash running a script in the checkout', () => {
    const s = commandScript('bash', 'C:\\Users\\me\\hlg win', "echo 'hi'");
    expect(s.file).toBe('.win-test-run.sh');
    expect(s.body).toBe(`cd "$(dirname "$0")" || exit 1\necho 'hi'\n`);
    expect(s.argv).toEqual([GIT_BASH, ['-l', '/c/Users/me/hlg win/.win-test-run.sh']]);
  });
});
