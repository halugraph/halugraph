/**
 * The cross-platform helpers of the template tests (templates/testPlatform.ts). Pure parts are checked for
 * both platforms everywhere; the rest runs for real on whichever OS runs the suite.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { IS_WINDOWS, copyDir, findPython, gitBashCandidates, linkDir, posixShell, pythonCandidates, sh } from './testPlatform';

const temps: string[] = [];
afterAll(() => {
  for (const t of temps) fs.rmSync(t, { recursive: true, force: true });
});
const tmpdir = (prefix: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
};

describe('gitBashCandidates', () => {
  it('finds <git>/bin/bash.exe above git --exec-path (Git for Windows layout), then the program folders', () => {
    const c = gitBashCandidates('C:/Program Files/Git/mingw64/libexec/git-core\n', ['C:\\Program Files', undefined, 'D:\\Tools\\']);
    expect(c).toContain('C:\\Program Files\\Git\\bin\\bash.exe');
    expect(c.indexOf('C:\\Program Files\\Git\\bin\\bash.exe')).toBeLessThan(c.indexOf('D:\\Tools\\Git\\bin\\bash.exe'));
    expect(new Set(c).size).toBe(c.length);
  });

  it('never proposes a bare bash (on Windows that is WSL)', () => {
    for (const c of gitBashCandidates('', ['C:\\Program Files'])) expect(c).toMatch(/\\Git\\bin\\bash\.exe$/);
    expect(gitBashCandidates('', [])).toEqual([]);
  });
});

describe('pythonCandidates', () => {
  it('follows the launchers: py -3 first on Windows, python3 first elsewhere', () => {
    expect(pythonCandidates('win32')).toEqual([['py', '-3'], ['python'], ['python3']]);
    expect(pythonCandidates('linux')).toEqual([['python3'], ['python']]);
    expect(pythonCandidates('darwin')[0]).toEqual(['python3']);
  });
});

describe('on this machine', () => {
  it('posixShell is Git Bash on Windows and /bin/bash elsewhere', () => {
    const shell = posixShell();
    if (IS_WINDOWS) expect(shell).toMatch(/\\Git\\bin\\bash\.exe$/i);
    else expect(shell).toBe('/bin/bash');
    const r = sh(os.tmpdir(), 'echo "$BASH_VERSION"; command -v cp mkdir diff tee grep tail node');
    expect(r.status, r.out).toBe(0);
    expect(r.out.split('\n').filter(Boolean)).toHaveLength(8);
  });

  it('sh runs a command verbatim: quotes, $, globs and unicode survive', () => {
    const r = sh(tmpdir('hlg sh ✨ '), `printf '%s|' 'a  b' "$((1+2))" '*' 'ü ✨' "it's"`);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toBe(`a  b|3|*|ü ✨|it's|`);
  });

  it('Git Bash rewrites a /-leading argument of a Windows program — why the procedures never pass one', () => {
    const r = sh(os.tmpdir(), `node -e 'console.log(process.argv[1])' /preview/latest`);
    expect(r.status, r.out).toBe(0);
    if (IS_WINDOWS) expect(r.out.trim()).toMatch(/^[A-Za-z]:[\\/].*preview[\\/]latest$/);
    else expect(r.out.trim()).toBe('/preview/latest');
  });

  it('findPython returns a python ≥ 3.8 that runs', () => {
    const py = findPython();
    expect(py, 'no python 3.8+ (the client needs one)').not.toBeNull();
    const r = spawnSync(py![0], [...py!.slice(1), '-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' });
    expect(r.stdout.trim()).toBe('3');
  });

  it('linkDir links a folder without privileges, and removing the link never touches the target', () => {
    const base = tmpdir('hlg link ✨ ');
    const target = path.join(base, 'target');
    fs.mkdirSync(path.join(target, 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(target, 'pkg', 'index.js'), 'x');
    const project = path.join(base, 'my project — 音');
    fs.mkdirSync(project);
    linkDir(target, path.join(project, 'node_modules'));
    expect(fs.readFileSync(path.join(project, 'node_modules', 'pkg', 'index.js'), 'utf8')).toBe('x');
    fs.rmSync(project, { recursive: true, force: true });
    expect(fs.readFileSync(path.join(target, 'pkg', 'index.js'), 'utf8')).toBe('x');
  });

  it('copyDir copies into a path with spaces and unicode (fs.cpSync does not on Windows)', () => {
    const base = tmpdir('hlg copy ✨ ');
    const src = path.join(base, 'src');
    fs.mkdirSync(path.join(src, 'a', 'b'), { recursive: true });
    fs.writeFileSync(path.join(src, 'top.txt'), 'top');
    fs.writeFileSync(path.join(src, 'a', 'b', 'deep ü.ts'), 'deep');
    const dst = path.join(base, 'my project — 音', 'app');
    copyDir(src, dst);
    expect(fs.readFileSync(path.join(dst, 'top.txt'), 'utf8')).toBe('top');
    expect(fs.readFileSync(path.join(dst, 'a', 'b', 'deep ü.ts'), 'utf8')).toBe('deep');
  });
});
