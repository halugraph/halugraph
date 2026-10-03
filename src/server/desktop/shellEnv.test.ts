/**
 * The login shell's PATH for a desktop start (spec §14.5 step 2): the command forms per shell (pure), parsing the
 * output between the markers, the merge, and the runner against fake shells (noise around the markers, stdin at EOF,
 * a hang killed at an injected limit with its child — asserted by order, never by duration — exit 1, an abort), plus
 * a real `bash -i -l -c` in a temp HOME whose profile adds a folder to the PATH.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { removeTree } from '../testSpawn';
import { PATH_SCRIPT, applyLoginShellPath, loginShellCommand, loginShellKind, loginShellPath, mergeLoginPath, parseLoginShellOutput } from './shellEnv';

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

describe('loginShellKind and loginShellCommand (pure)', () => {
  it('the kind by the shell\'s name', () => {
    for (const s of ['/bin/bash', '/usr/bin/zsh', 'sh', '/bin/dash', '/bin/ksh', '/opt/homebrew/bin/bash', '/usr/bin/elvish']) expect(loginShellKind(s), s).toBe('sh');
    expect(loginShellKind('/usr/bin/fish')).toBe('fish');
    expect(loginShellKind('/home/a/.cargo/bin/nu')).toBe('nu');
    expect(loginShellKind('/bin/tcsh')).toBe('csh');
    expect(loginShellKind('/bin/csh')).toBe('csh');
  });

  it('sh-like, zsh, fish: -i -l -c; csh / tcsh: -i -c (tcsh is a login shell only with -l alone); nu: ^ in front', () => {
    const m = 'HLGPATH_0123456789abcdef';
    expect(loginShellCommand('/bin/bash', '/usr/bin/node', m)).toEqual({ command: '/bin/bash', args: ['-i', '-l', '-c', `'/usr/bin/node' -e '${PATH_SCRIPT}' ${m}`] });
    expect(loginShellCommand('/bin/zsh', '/usr/bin/node', m)).toEqual({ command: '/bin/zsh', args: ['-i', '-l', '-c', `'/usr/bin/node' -e '${PATH_SCRIPT}' ${m}`] });
    expect(loginShellCommand('/usr/bin/fish', '/usr/bin/node', m)).toEqual({ command: '/usr/bin/fish', args: ['-i', '-l', '-c', `'/usr/bin/node' -e '${PATH_SCRIPT}' ${m}`] });
    expect(loginShellCommand('/bin/tcsh', '/usr/bin/node', m)).toEqual({ command: '/bin/tcsh', args: ['-i', '-c', `'/usr/bin/node' -e '${PATH_SCRIPT}' ${m}`] });
    expect(loginShellCommand('/usr/bin/nu', '/usr/bin/node', m)).toEqual({ command: '/usr/bin/nu', args: ['-i', '-l', '-c', `^'/usr/bin/node' -e '${PATH_SCRIPT}' ${m}`] });
  });

  it("a node path with a ' (and spaces) is quoted for each shell", () => {
    const node = "/home/o'brien/my node/bin/node";
    const m = 'HLGPATH_x';
    const cmd = (shell: string) => (loginShellCommand(shell, node, m) as { args: string[] }).args.at(-1)!;
    expect(cmd('/bin/bash')).toBe(`'/home/o'\\''brien/my node/bin/node' -e '${PATH_SCRIPT}' ${m}`);
    expect(cmd('/usr/bin/fish')).toBe(`'/home/o\\'brien/my node/bin/node' -e '${PATH_SCRIPT}' ${m}`);
    expect(cmd('/bin/tcsh')).toBe(`'/home/o'\\''brien/my node/bin/node' -e '${PATH_SCRIPT}' ${m}`);
    expect(cmd('/usr/bin/nu')).toBe(`^"/home/o'brien/my node/bin/node" -e '${PATH_SCRIPT}' ${m}`);
    expect((loginShellCommand('/usr/bin/fish', '/a\\b/node', m) as { args: string[] }).args.at(-1)).toBe(`'/a\\\\b/node' -e '${PATH_SCRIPT}' ${m}`);
    // nu's single quotes take everything literally; only a ' moves the value into double quotes
    expect((loginShellCommand('/usr/bin/nu', '/a\\b"c/node', m) as { args: string[] }).args.at(-1)).toBe(`^'/a\\b"c/node' -e '${PATH_SCRIPT}' ${m}`);
    expect((loginShellCommand('/usr/bin/nu', `/a\\b"c'd/node`, m) as { args: string[] }).args.at(-1)).toBe(`^"/a\\\\b\\"c'd/node" -e '${PATH_SCRIPT}' ${m}`);
  });

  it('refuses what it cannot quote safely: a newline anywhere, a ! for csh (history), a bad marker', () => {
    expect(loginShellCommand('/bin/bash', '/a\nb/node', 'HLGPATH_x')).toEqual({ error: expect.stringMatching(/line break/) });
    expect(loginShellCommand('/bin/tcsh', '/a!b/node', 'HLGPATH_x')).toEqual({ error: expect.stringMatching(/!/) });
    expect(loginShellCommand('/bin/bash', '/a!b/node', 'HLGPATH_x')).toMatchObject({ command: '/bin/bash' });
    expect(loginShellCommand('/bin/bash', '/n', 'bad marker')).toEqual({ error: expect.stringMatching(/marker/) });
  });

  it('the script has nothing any of these shells would expand inside single quotes', () => {
    expect(PATH_SCRIPT).not.toMatch(/['"`$\\!\n]/);
  });
});

describe('parseLoginShellOutput and mergeLoginPath', () => {
  it('the text between the first two markers; rc noise before and after is ignored', () => {
    const m = 'HLGPATH_abc';
    expect(parseLoginShellOutput(`welcome!\n\x1b]0;title\x07${m}/a:/b${m}bye\n`, m)).toBe('/a:/b');
    expect(parseLoginShellOutput(`${m}${m}`, m)).toBe('');
    expect(parseLoginShellOutput(`${m}/a only one`, m)).toBeNull();
    expect(parseLoginShellOutput('nothing', m)).toBeNull();
  });

  it('the shell\'s entries first, then the server\'s own (not repeated), then the folder of this Node', () => {
    expect(mergeLoginPath('/home/a/.nvm/bin:/usr/bin', '/usr/bin:/snap/bin', '/opt/node/bin', ':')).toBe('/home/a/.nvm/bin:/usr/bin:/snap/bin:/opt/node/bin');
    expect(mergeLoginPath('/a::/b:/a', '', '/a', ':')).toBe('/a:/b');
    expect(mergeLoginPath(null, '/usr/bin', '/opt/node/bin', ':')).toBe('/usr/bin:/opt/node/bin');
    expect(mergeLoginPath(null, '/usr/bin:/opt/node/bin', '/opt/node/bin', ':')).toBe('/usr/bin:/opt/node/bin');
  });
});

/** A fake login shell (sh): records its arguments, prints noise, then runs the -c command with sh (PATH changed). */
async function fakeShell(dir: string, name: string, body: string): Promise<string> {
  const file = path.join(dir, name);
  await fsp.writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(pred: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe.skipIf(WIN)('loginShellPath with fake shells (POSIX only — Windows has no login-shell step: halugraph.exe gives the registry PATH)', () => {
  it('noisy rc output around the markers; stdin is at EOF; the PATH the shell set comes back', async () => {
    const dir = await tmp('hlg-shellenv-');
    const args = path.join(dir, 'args');
    const shell = await fakeShell(
      dir,
      'bash',
      `printf '%s\\n' "$@" > '${args}'\ncat >/dev/null\necho 'rc noise: welcome'\nprintf 'more noise'\nPATH="/opt/from rc/bin:$PATH" exec /bin/sh -c "$4"`,
    );
    const res = await loginShellPath({ shell, nodePath: process.execPath, env: { PATH: '/usr/bin:/bin' } });
    expect(res).toEqual({ ok: true, path: '/opt/from rc/bin:/usr/bin:/bin' });
    expect(fs.readFileSync(args, 'utf8').split('\n').slice(0, 3)).toEqual(['-i', '-l', '-c']);
  });

  it('exit 1 before printing → failed with the reason; a shell that cannot start → failed', async () => {
    const dir = await tmp('hlg-shellenv-fail-');
    const shell = await fakeShell(dir, 'zsh', `echo 'broken rc' >&2\nexit 1`);
    const res = await loginShellPath({ shell, nodePath: process.execPath, env: { PATH: '/bin' } });
    expect(res).toEqual({ ok: false, reason: expect.stringMatching(/exited with code 1.*broken rc/) });
    expect(await loginShellPath({ shell: path.join(dir, 'missing-shell'), nodePath: process.execPath, env: {} })).toEqual({ ok: false, reason: expect.stringMatching(/cannot start/) });
    const quiet = await fakeShell(dir, 'sh', 'exit 0');
    expect(await loginShellPath({ shell: quiet, nodePath: process.execPath, env: {} })).toEqual({ ok: false, reason: expect.stringMatching(/printed no PATH/) });
  });

  it('a hang → killed at the injected limit, with its child (the whole process group)', async () => {
    const dir = await tmp('hlg-shellenv-hang-');
    const pids = path.join(dir, 'pids');
    const shell = await fakeShell(dir, 'bash', `sleep 1000 &\necho "$$ $!" > '${pids}.tmp' && mv '${pids}.tmp' '${pids}'\nwait`);
    let fire: () => void = () => undefined;
    const pending = loginShellPath({ shell, nodePath: process.execPath, env: { PATH: process.env.PATH }, limit: { start: (f) => ((fire = f), { cancel: () => undefined }) } });
    await waitFor(() => fs.existsSync(pids), 'the hanging shell');
    const [sh, child] = fs.readFileSync(pids, 'utf8').trim().split(' ').map(Number);
    expect(alive(sh) && alive(child)).toBe(true);
    fire();
    expect(await pending).toEqual({ ok: false, reason: expect.stringMatching(/no answer in time/) });
    await waitFor(() => !alive(sh) && !alive(child), 'the shell and its child to be gone');
  });

  it('an abort (the picker was cancelled) kills it too', async () => {
    const dir = await tmp('hlg-shellenv-abort-');
    const pids = path.join(dir, 'pids');
    const shell = await fakeShell(dir, 'bash', `sleep 1000 &\necho "$$ $!" > '${pids}.tmp' && mv '${pids}.tmp' '${pids}'\nwait`);
    const ac = new AbortController();
    const pending = loginShellPath({ shell, nodePath: process.execPath, env: { PATH: process.env.PATH }, signal: ac.signal });
    await waitFor(() => fs.existsSync(pids), 'the hanging shell');
    const [sh, child] = fs.readFileSync(pids, 'utf8').trim().split(' ').map(Number);
    ac.abort();
    expect(await pending).toEqual({ ok: false, reason: expect.stringMatching(/stopped/) });
    await waitFor(() => !alive(sh) && !alive(child), 'the shell and its child to be gone');
  });

  it('the answer is taken at the second marker even when the shell lingers (a daemon an rc file started keeps the pipe)', async () => {
    const dir = await tmp('hlg-shellenv-linger-');
    const release = path.join(dir, 'release');
    const shell = await fakeShell(dir, 'bash', `/bin/sh -c "$4"\nwhile [ ! -e '${release}' ]; do sleep 0.05; done`);
    const res = await loginShellPath({ shell, nodePath: process.execPath, env: { PATH: `/x/bin:${process.env.PATH}` } });
    expect(res).toEqual({ ok: true, path: `/x/bin:${process.env.PATH}` });
    await fsp.writeFile(release, '');
  });

  it('applyLoginShellPath: sets PATH (shell, own, the folder of this Node); on failure keeps it plus that folder and says why', async () => {
    const dir = await tmp('hlg-shellenv-apply-');
    const nodeDir = path.dirname(process.execPath);
    const good = await fakeShell(dir, 'bash', `PATH="/from/rc:$PATH" exec /bin/sh -c "$4"`);
    const env: Record<string, string | undefined> = { PATH: '/usr/bin', SHELL: good };
    const lines: string[] = [];
    await applyLoginShellPath({ env, nodePath: process.execPath, log: (l) => lines.push(l) });
    expect(env.PATH).toBe(`/from/rc:/usr/bin:${nodeDir}`);
    expect(lines).toEqual([]);
    const bad = await fakeShell(dir, 'zsh', 'exit 3');
    const env2: Record<string, string | undefined> = { PATH: '/usr/bin', SHELL: bad };
    await applyLoginShellPath({ env: env2, nodePath: process.execPath, log: (l) => lines.push(l) });
    expect(env2.PATH).toBe(`/usr/bin:${nodeDir}`);
    expect(lines).toEqual([expect.stringMatching(/^halugraph: the login shell's PATH is not used — .*exited with code 3/)]);
  });
});

const BASH = !WIN && spawnSync('sh', ['-c', 'command -v bash'], { stdio: 'ignore' }).status === 0;

describe.runIf(BASH)('a real bash -i -l -c in a temp HOME (Linux, macOS)', () => {
  it('its profile\'s PATH comes back, rc output and job-control warnings notwithstanding', async () => {
    const home = await tmp('hlg-shellenv-bash-');
    await fsp.writeFile(path.join(home, '.bash_profile'), 'echo "hello from the profile"\nexport PATH="$HOME/my tools/bin:$PATH"\n');
    const res = await loginShellPath({ shell: 'bash', nodePath: process.execPath, env: { HOME: home, PATH: '/usr/bin:/bin', TERM: 'dumb' } });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.path.split(':')[0]).toBe(path.join(home, 'my tools', 'bin'));
  });
});
it.skipIf(BASH)('a real bash -i -l -c — skipped: no bash on this machine (or Windows: no login-shell step there)', () => undefined);
