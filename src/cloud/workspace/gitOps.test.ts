import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { removeTree } from '../../server/testSpawn';
import { branchCommit, cloneBundle, openBundle, setTracking } from './gitOps';

let dir: string;
let env: NodeJS.ProcessEnv;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
}

async function repo(at: string, files: Record<string, string>, branch = 'main'): Promise<string> {
  await fsp.mkdir(at, { recursive: true });
  git(at, 'init', '--quiet', `--initial-branch=${branch}`);
  for (const [f, text] of Object.entries(files)) {
    await fsp.mkdir(path.dirname(path.join(at, f)), { recursive: true });
    await fsp.writeFile(path.join(at, f), text);
  }
  git(at, 'add', '-A');
  git(at, 'commit', '--quiet', '-m', 'first');
  return git(at, 'rev-parse', 'HEAD');
}

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg ws git ß-'));
  await fsp.writeFile(path.join(dir, '.gitconfig'), '[user]\n\tname = T\n\temail = t@example.invalid\n');
  env = { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: path.join(dir, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
});
afterEach(async () => {
  await removeTree(dir);
});

describe('bundles (spec §13.8)', () => {
  it('streams `git bundle create - refs/heads/<branch>` that clones back', async () => {
    const src = path.join(dir, 'src proj');
    const head = await repo(src, { '.hlg': 'name: x\n', 'graphs/main.yml': 'nodes: []\n' }, 'feature/ä');
    expect(await branchCommit(src, 'feature/ä', env)).toBe(head);
    const b = openBundle(src, 'feature/ä', env);
    const file = path.join(dir, 'out.bundle');
    await pipeline(b.stream, fs.createWriteStream(file));
    expect(await b.done).toMatchObject({ code: 0 });
    expect(execFileSync('git', ['bundle', 'list-heads', file], { env, encoding: 'utf8' })).toContain(`${head} refs/heads/feature/ä`);
  });
  it('branchCommit is null for a missing branch, a non-repository and an invalid name', async () => {
    const src = path.join(dir, 'src');
    await repo(src, { a: 'a' });
    expect(await branchCommit(src, 'nope', env)).toBeNull();
    expect(await branchCommit(dir, 'main', env)).toBeNull();
    for (const bad of ['-f', '+main', 'x:main', '../x', 'a b']) expect(await branchCommit(src, bad, env), bad).toBeNull();
    // git itself accepts "+main" as a branch name; halugraph never builds a refspec from it (spec §13.8)
    git(src, 'branch', '+main');
    expect(git(src, 'rev-parse', 'refs/heads/+main')).toMatch(/^[0-9a-f]{40}$/);
    expect(await branchCommit(src, '+main', env)).toBeNull();
    expect(() => openBundle(src, '+main', env)).toThrow();
  });
});

describe('cloneBundle (import, spec §13.8)', () => {
  async function bundleOf(src: string, branch: string): Promise<string> {
    const file = path.join(dir, `${path.basename(src)}.bundle`);
    execFileSync('git', ['bundle', 'create', file, `refs/heads/${branch}`], { cwd: src, env, stdio: 'ignore' });
    return file;
  }

  it('clones, removes origin and sets refs/remotes/github/<branch>', async () => {
    const src = path.join(dir, 'src');
    const head = await repo(src, { '.hlg': 'name: x\n', 'README.md': 'hi' }, 'trunk');
    const bundle = await bundleOf(src, 'trunk');
    const dest = path.join(dir, 'projects', '.import-x');
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await cloneBundle({ bundle, branch: 'trunk', dest, env });
    expect(fs.readFileSync(path.join(dest, 'README.md'), 'utf8')).toBe('hi');
    expect(git(dest, 'remote')).toBe('');
    expect(git(dest, 'rev-parse', 'refs/remotes/github/trunk')).toBe(head);
    expect(git(dest, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('trunk');
    expect(() => git(dest, 'config', '--get', 'branch.trunk.remote')).toThrow(); // no tracking config of the removed origin
  });
  it('refuses a repository without a .hlg at its root and leaves nothing behind', async () => {
    const src = path.join(dir, 'plain');
    await repo(src, { 'sub/.hlg': 'name: nested\n' });
    const bundle = await bundleOf(src, 'main');
    const dest = path.join(dir, 'projects', '.import-y');
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await expect(cloneBundle({ bundle, branch: 'main', dest, env })).rejects.toMatchObject({ status: 409, code: 'not-a-project' });
    expect(fs.existsSync(dest)).toBe(false);
  });
  it.skipIf(process.platform === 'win32')('POSIX: a .hlg that is a symlink does not count (cloud mode is Linux-only, spec §13)', async () => {
    const src = path.join(dir, 'linky');
    await fsp.mkdir(src);
    await fsp.symlink('/etc/hostname', path.join(src, '.hlg'));
    git(src, 'init', '--quiet', '--initial-branch=main');
    git(src, 'add', '-A');
    git(src, 'commit', '--quiet', '-m', 'x');
    const bundle = await bundleOf(src, 'main');
    const dest = path.join(dir, 'projects', '.import-z');
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await expect(cloneBundle({ bundle, branch: 'main', dest, env })).rejects.toMatchObject({ code: 'not-a-project' });
    expect(fs.existsSync(dest)).toBe(false);
  });
  it('refuses a corrupt bundle, a missing branch and an invalid branch name; nothing left behind', async () => {
    const src = path.join(dir, 'src');
    await repo(src, { '.hlg': 'x' });
    const bundle = await bundleOf(src, 'main');
    const corrupt = path.join(dir, 'corrupt.bundle');
    const bytes = fs.readFileSync(bundle);
    bytes.fill(0x41, bytes.length - 60, bytes.length - 30);
    fs.writeFileSync(corrupt, bytes);
    const dest = path.join(dir, 'projects', '.import-c');
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await expect(cloneBundle({ bundle: corrupt, branch: 'main', dest, env })).rejects.toMatchObject({ status: 400 });
    expect(fs.existsSync(dest)).toBe(false);
    await expect(cloneBundle({ bundle, branch: 'other', dest, env })).rejects.toMatchObject({ status: 400 });
    expect(fs.existsSync(dest)).toBe(false);
    await expect(cloneBundle({ bundle, branch: '-main', dest, env })).rejects.toMatchObject({ status: 400 });
    await fsp.writeFile(path.join(dir, 'garbage.bundle'), 'not a bundle');
    await expect(cloneBundle({ bundle: path.join(dir, 'garbage.bundle'), branch: 'main', dest, env })).rejects.toMatchObject({ status: 400 });
    expect(fs.existsSync(dest)).toBe(false);
  });
});

describe('setTracking', () => {
  it('sets refs/remotes/github/<branch> to an existing commit; refuses bad input', async () => {
    const src = path.join(dir, 'src');
    const head = await repo(src, { a: 'a' });
    await setTracking(src, 'main', head, env);
    expect(git(src, 'rev-parse', 'refs/remotes/github/main')).toBe(head);
    await expect(setTracking(src, 'main', 'f'.repeat(40), env)).rejects.toMatchObject({ status: 409 });
    await expect(setTracking(src, 'x:y', head, env)).rejects.toMatchObject({ status: 400 });
    await expect(setTracking(src, 'main', 'HEAD', env)).rejects.toMatchObject({ status: 400 });
  });
});
