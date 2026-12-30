import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_COMMIT_MESSAGE, FALLBACK_EMAIL, FALLBACK_NAME, Git, GitError, INDEX_LOCK_MARKER, PERSONAL_FILES, excludeLine, gitPathFile } from './git';
import { rmrf } from './fsutil';

const WIN = process.platform === 'win32';
// Names with glob characters (taken literally by git). `*` and `?` cannot be in a Windows file name: there the
// glob is `[x]` alone plus a decoy the glob would match.
const GLOB_GRAPH = WIN ? '[x] (1).yml' : '[x]*.yml';
const GLOB_FILE = WIN ? '[a] {1}.txt' : '[a]*.txt';
const GLOB_DECOY = WIN ? 'a {1}.txt' : 'a.txt'; // what GLOB_FILE matches as a glob

const tmpDirs: string[] = [];
async function tmp(prefix = 'hlg-git-'): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => rmrf(d)));
});

/**
 * Deterministic git environment: an empty (or given) global config, no system config, no identity
 * from the environment, and discovery stopped at the temp dir's parent.
 */
async function gitEnv(globalConfig = ''): Promise<NodeJS.ProcessEnv> {
  const home = await tmp('hlg-git-home-');
  const cfg = path.join(home, 'gitconfig');
  await fsp.writeFile(cfg, globalConfig);
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: home, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[k];
  return env;
}

function rawGit(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' });
}

async function repo(globalConfig = ''): Promise<{ dir: string; git: Git; env: NodeJS.ProcessEnv }> {
  const env = await gitEnv(globalConfig);
  const dir = await tmp('hlg git repo ü-');
  const git = new Git(dir, { env });
  await git.init();
  return { dir, git, env };
}

describe('availability and repository detection', () => {
  it('detects git and a missing binary', async () => {
    const env = await gitEnv();
    expect(await new Git(os.tmpdir(), { env }).isAvailable()).toBe(true);
    expect(await new Git(os.tmpdir(), { env, binary: '/nonexistent/git-binary' }).isAvailable()).toBe(false);
  });

  it('reports non-repositories', async () => {
    const env = await gitEnv();
    const dir = await tmp();
    const git = new Git(dir, { env });
    expect(await git.isRepo()).toBe(false);
    expect(await git.toplevel()).toBeNull();
    expect(await git.head()).toBeNull();
    expect(await git.log()).toEqual([]);
  });

  it('reports a missing root folder as not a repository', async () => {
    const env = await gitEnv();
    const git = new Git(path.join(await tmp(), 'missing'), { env });
    expect(await git.isRepo()).toBe(false);
    expect(await git.toplevel()).toBeNull();
  });

  it('init creates a repository (default branch main unless configured)', async () => {
    const { dir, git, env } = await repo();
    expect(await git.isRepo()).toBe(true);
    expect(await git.toplevel()).toBe(dir);
    expect(await git.head()).toBeNull();
    expect(await git.log()).toEqual([]);
    expect(rawGit(dir, env, 'symbolic-ref', '--short', 'HEAD').trim()).toBe('main');
    await git.init(); // idempotent
    expect(await git.isRepo()).toBe(true);
  });

  it('respects a configured init.defaultBranch', async () => {
    const { dir, env } = await repo('[init]\n\tdefaultBranch = trunk\n');
    expect(rawGit(dir, env, 'symbolic-ref', '--short', 'HEAD').trim()).toBe('trunk');
  });

  it('init creates a missing root folder', async () => {
    const env = await gitEnv();
    const dir = path.join(await tmp(), 'new dir', 'deeper');
    const git = new Git(dir, { env });
    await git.init();
    expect(await git.isRepo()).toBe(true);
  });

  it('ignores GIT_DIR / GIT_WORK_TREE from the environment (e.g. when run inside a git hook)', async () => {
    const other = await repo();
    const env = { ...(await gitEnv()), GIT_DIR: path.join(other.dir, '.git'), GIT_WORK_TREE: other.dir };
    const dir = await tmp();
    const git = new Git(dir, { env });
    expect(await git.isRepo()).toBe(false);
    await git.init();
    await fsp.writeFile(path.join(dir, 'f'), 'x');
    expect(await git.commitAll('mine')).toMatch(/^[0-9a-f]{40}$/);
    expect(await other.git.log()).toEqual([]);
  });
});

describe('commitAll', () => {
  it('commits everything with the halugraph identity when none is configured', async () => {
    const { dir, git, env } = await repo();
    await fsp.writeFile(path.join(dir, 'a.txt'), 'a');
    await fsp.mkdir(path.join(dir, 'sub dir ü'));
    await fsp.writeFile(path.join(dir, 'sub dir ü', 'b c.txt'), 'b');
    const sha = await git.commitAll('first');
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(await git.head()).toBe(sha);
    expect(rawGit(dir, env, 'log', '-1', '--format=%an <%ae>|%cn <%ce>').trim()).toBe(
      `${FALLBACK_NAME} <${FALLBACK_EMAIL}>|${FALLBACK_NAME} <${FALLBACK_EMAIL}>`,
    );
    expect(rawGit(dir, env, 'status', '--porcelain')).toBe('');
    expect(FALLBACK_NAME).toBe('halugraph');
    expect(FALLBACK_EMAIL).toBe('halugraph@localhost');
  });

  it('uses the configured identity when there is one', async () => {
    const { dir, git, env } = await repo('[user]\n\tname = Ada Lovelace\n\temail = ada@example.org\n');
    await fsp.writeFile(path.join(dir, 'a'), 'a');
    await git.commitAll('x');
    expect(rawGit(dir, env, 'log', '-1', '--format=%an <%ae>').trim()).toBe('Ada Lovelace <ada@example.org>');
  });

  it('fills in only the missing half of a partial identity', async () => {
    const { dir, git, env } = await repo('[user]\n\tname = Only Name\n');
    await fsp.writeFile(path.join(dir, 'a'), 'a');
    await git.commitAll('x');
    expect(rawGit(dir, env, 'log', '-1', '--format=%an <%ae>').trim()).toBe(`Only Name <${FALLBACK_EMAIL}>`);
  });

  it('returns null when there is nothing to commit (also on an empty repository)', async () => {
    const { dir, git } = await repo();
    expect(await git.commitAll('nothing')).toBeNull();
    await fsp.writeFile(path.join(dir, 'a'), 'a');
    const sha = await git.commitAll('one');
    expect(await git.commitAll('again')).toBeNull();
    expect(await git.head()).toBe(sha);
  });

  it('commits deletions and ignores .gitignored files', async () => {
    const { dir, git, env } = await repo();
    await fsp.writeFile(path.join(dir, '.gitignore'), 'ignored/\n');
    await fsp.writeFile(path.join(dir, 'a'), 'a');
    await git.commitAll('add');
    await fsp.rm(path.join(dir, 'a'));
    await fsp.mkdir(path.join(dir, 'ignored'));
    await fsp.writeFile(path.join(dir, 'ignored', 'x'), 'x');
    expect(await git.commitAll('delete')).not.toBeNull();
    expect(rawGit(dir, env, 'ls-files').trim()).toBe('.gitignore');
  });

  // macOS / Windows: git sets core.ignorecase there. After a case-only rename (Foo.yml deleted, foo.yml
  // written) `git add -A` alone records the deletion but skips foo.yml as "already tracked" → the file
  // silently drops out of git. Linux with core.ignorecase=true shows the same (simulated here); on Windows
  // and macOS the disk really is case-insensitive.
  it('case-only renames on a case-insensitive setup: the removed spelling is dropped from the index first', async () => {
    const { dir, git, env } = await repo();
    rawGit(dir, env, 'config', 'core.ignorecase', 'true');
    await fsp.mkdir(path.join(dir, 'graphs', 'My Folder ü'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'graphs', 'My Folder ü', 'Foo.yml'), 'old');
    await fsp.writeFile(path.join(dir, 'graphs', GLOB_GRAPH), 'glob chars');
    await git.commitAll('add');
    await fsp.rm(path.join(dir, 'graphs', 'My Folder ü', 'Foo.yml'));
    await fsp.writeFile(path.join(dir, 'graphs', 'My Folder ü', 'foo.yml'), 'new');
    const sha = await git.commitAll('rename', { removed: ['graphs/My Folder ü/Foo.yml', 'graphs/never-tracked.yml', 'graphs/*.yml' /* literal, not a glob */] });
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(rawGit(dir, env, '-c', 'core.quotepath=false', 'ls-files').trim().split('\n').sort()).toEqual(['graphs/My Folder ü/foo.yml', `graphs/${GLOB_GRAPH}`]);
    expect(rawGit(dir, env, 'status', '--porcelain')).toBe('');
    expect(rawGit(dir, env, 'show', 'HEAD:graphs/My Folder ü/foo.yml')).toBe('new');
  });

  it('removed paths that still exist on disk are committed as they are (nothing is lost)', async () => {
    const { dir, git, env } = await repo();
    await fsp.writeFile(path.join(dir, 'a'), 'a');
    await git.commitAll('add');
    await fsp.writeFile(path.join(dir, 'a'), 'a2');
    expect(await git.commitAll('keep', { removed: ['a'] })).toMatch(/^[0-9a-f]{40}$/);
    expect(rawGit(dir, env, 'ls-files').trim()).toBe('a');
    expect(rawGit(dir, env, 'show', 'HEAD:a')).toBe('a2');
    // and nothing to commit stays nothing to commit
    expect(await git.commitAll('again', { removed: ['a', 'gone'] })).toBeNull();
  });

  it('commitPaths commits only the given paths (unicode, spaces, glob characters); the rest stays pending', async () => {
    const { dir, git, env } = await repo();
    await fsp.writeFile(path.join(dir, 'base.txt'), 'v1');
    await git.commitAll('base');
    await fsp.writeFile(path.join(dir, 'base.txt'), 'v2'); // pending edit of the user
    await fsp.writeFile(path.join(dir, 'staged.txt'), 's');
    rawGit(dir, env, 'add', 'staged.txt');
    await fsp.mkdir(path.join(dir, 'sub dir ü'));
    await fsp.writeFile(path.join(dir, 'sub dir ü', 'new file ✨.md'), 'n');
    await fsp.writeFile(path.join(dir, GLOB_FILE), 'g');
    await fsp.writeFile(path.join(dir, GLOB_DECOY), 'not me'); // would match the glob if it were one
    await fsp.writeFile(path.join(dir, '.gitignore'), 'secret.log\n');
    await fsp.writeFile(path.join(dir, 'secret.log'), 'x');
    const sha = await git.commitPaths('init', ['sub dir ü/new file ✨.md', GLOB_FILE, 'secret.log', '.gitignore', 'sub dir ü/new file ✨.md']);
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    const committed = rawGit(dir, env, '-c', 'core.quotepath=false', 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort();
    expect(committed).toEqual(['.gitignore', GLOB_FILE, 'sub dir ü/new file ✨.md']);
    const decoy = GLOB_DECOY.includes(' ') ? `"${GLOB_DECOY}"` : GLOB_DECOY;
    expect(rawGit(dir, env, 'status', '--porcelain').split('\n').filter(Boolean).sort()).toEqual([' M base.txt', `?? ${decoy}`, 'A  staged.txt'].sort());
    expect(await git.commitPaths('again', ['sub dir ü/new file ✨.md', 'secret.log'])).toBeNull(); // nothing new
    expect(await git.commitPaths('none', [])).toBeNull();
  });

  it('keeps messages exact: newlines, unicode, quotes, leading dashes, # lines, shell syntax', async () => {
    const { dir, git } = await repo();
    const messages = ['Save: graphs main, synth/voice; nodes ui/slider', 'multi\n\nline body ü 🎛️\n# not a comment', '--amend -m "quoted" \'single\'', '$(touch pwned) `touch pwned2`; rm -rf /tmp/x'];
    for (const [i, msg] of messages.entries()) {
      await fsp.writeFile(path.join(dir, `f${i}`), String(i));
      await git.commitAll(msg);
    }
    const log = await git.log();
    expect(log.map((c) => c.message)).toEqual([...messages].reverse());
    expect(fs.existsSync(path.join(dir, 'pwned'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'pwned2'))).toBe(false);
  });

  it('uses a default message for empty / blank messages', async () => {
    const { dir, git } = await repo();
    await fsp.writeFile(path.join(dir, 'a'), 'a');
    await git.commitAll('   \n ');
    expect((await git.log())[0].message).toBe(DEFAULT_COMMIT_MESSAGE);
  });

  it('serializes concurrent commits (no index.lock failures, nothing lost)', async () => {
    const { dir, git, env } = await repo();
    const shas = await Promise.all(
      Array.from({ length: 12 }, async (_, i) => {
        await fsp.writeFile(path.join(dir, `file-${i}.txt`), `content ${i}`);
        return git.commitAll(`commit ${i}`);
      }),
    );
    const made = shas.filter((s): s is string => s !== null);
    expect(made.length).toBeGreaterThanOrEqual(1);
    expect(new Set(made).size).toBe(made.length);
    expect((await git.log(100)).length).toBe(made.length);
    expect(rawGit(dir, env, 'status', '--porcelain')).toBe('');
    expect(rawGit(dir, env, 'ls-files').trim().split('\n')).toHaveLength(12);
  });

  it('serializes commits across Git instances for the same root', async () => {
    const { dir, env } = await repo();
    const a = new Git(dir, { env });
    const b = new Git(dir + path.sep, { env });
    const results = await Promise.all(
      Array.from({ length: 6 }, async (_, i) => {
        await fsp.writeFile(path.join(dir, `f${i}`), String(i));
        return (i % 2 ? a : b).commitAll(`c${i}`);
      }),
    );
    expect(results.some((r) => r !== null)).toBe(true);
    expect(rawGit(dir, env, 'status', '--porcelain')).toBe('');
  });

  it('waits for a foreign index.lock to go away', async () => {
    const { dir, git } = await repo();
    await fsp.writeFile(path.join(dir, 'a'), 'a');
    const lock = path.join(dir, '.git', 'index.lock');
    await fsp.writeFile(lock, '');
    setTimeout(() => void fsp.rm(lock, { force: true }), 300);
    expect(await git.commitAll('after lock')).toMatch(/^[0-9a-f]{40}$/);
  });

  it('fails with a GitError outside a repository', async () => {
    const env = await gitEnv();
    const dir = await tmp();
    await fsp.writeFile(path.join(dir, 'a'), 'a');
    const err = await new Git(dir, { env }).commitAll('x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitError);
    expect((err as GitError).message).toMatch(/git add/);
  });

  it('fails with a GitError when git is missing', async () => {
    const env = await gitEnv();
    const err = await new Git(await tmp(), { env, binary: '/nonexistent/git-binary' }).commitAll('x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitError);
    expect((err as GitError).code).toBe('ENOENT');
  });

  it('times out hung git processes', async () => {
    const env = await gitEnv();
    const dir = await tmp();
    // a "git" that hangs, on every platform (no shebang scripts: Windows cannot execFile them): node, which
    // loads a blocking module through NODE_OPTIONS before it would look at the git arguments
    const hang = path.join(dir, 'hang.cjs');
    await fsp.writeFile(hang, 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);\n');
    const started = Date.now();
    const err = await new Git(dir, { env: { ...env, NODE_OPTIONS: `--require "${hang}"` }, binary: process.execPath, timeoutMs: 200 }).commitAll('x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitError);
    expect((err as GitError).message).toMatch(/timed out/);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('portability: line-ending settings, long paths, executables, git.exe paths (spec §10)', () => {
  it('a global core.autocrlf=true + core.safecrlf=true (common on Windows) never makes a save fatal', async () => {
    const { dir, git, env } = await repo('[core]\n\tautocrlf = true\n\tsafecrlf = true\n');
    // (plain git refuses this file: "fatal: LF would be replaced by CRLF")
    await fsp.writeFile(path.join(dir, 'lf.yml'), 'a: 1\nb: 2\n');
    expect(() => rawGit(dir, env, 'add', 'lf.yml')).toThrow(/CRLF/);
    await fsp.writeFile(path.join(dir, 'crlf.yml'), 'a: 1\r\nb: 2\r\n');
    expect(await git.commitAll('save')).toMatch(/^[0-9a-f]{40}$/);
    await fsp.writeFile(path.join(dir, 'more.yml'), 'c: 3\n');
    expect(await git.commitPaths('init', ['more.yml'])).toMatch(/^[0-9a-f]{40}$/);
    expect(rawGit(dir, env, 'ls-files').trim().split('\n').sort()).toEqual(['crlf.yml', 'lf.yml', 'more.yml']);
    expect(rawGit(dir, env, 'show', 'HEAD:more.yml')).toBe('c: 3\n');
  });

  it('with the project .gitattributes (* text=auto eol=lf) the repository holds LF even for a CRLF file', async () => {
    const { dir, git, env } = await repo('[core]\n\tautocrlf = true\n');
    await fsp.writeFile(path.join(dir, '.gitattributes'), '* text=auto eol=lf\n');
    await fsp.writeFile(path.join(dir, 'win.yml'), 'a: 1\r\nb: 2\r\n');
    await fsp.writeFile(path.join(dir, 'sketch.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0x0d, 0x0a]));
    await git.commitAll('save');
    expect(rawGit(dir, env, 'show', 'HEAD:win.yml')).toBe('a: 1\nb: 2\n');
    // binary content is never converted
    expect(execFileSync('git', ['show', 'HEAD:sketch.png'], { cwd: dir, env })).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0x0d, 0x0a]));
  });

  it('paths longer than 260 characters are committed (core.longpaths for Git for Windows)', async () => {
    const { dir, git, env } = await repo();
    const segs = Array.from({ length: 6 }, (_, i) => `folder number ${i} with a rather long name ü`);
    const rel = [...segs, 'a graph file with a long name too.yml'].join('/');
    expect(path.join(dir, rel).length).toBeGreaterThan(300);
    await fsp.mkdir(path.join(dir, ...segs), { recursive: true });
    await fsp.writeFile(path.join(dir, ...rel.split('/')), 'deep');
    expect(await git.commitAll('deep')).toMatch(/^[0-9a-f]{40}$/);
    expect(rawGit(dir, env, '-c', 'core.quotepath=false', '-c', 'core.longpaths=true', 'ls-files').trim()).toBe(rel);
    expect(await git.log(1)).toHaveLength(1);
  });

  it('executable paths are committed as 100755 where git does not trust the file system (core.fileMode=false, the Windows default)', async () => {
    const { dir, git, env } = await repo();
    rawGit(dir, env, 'config', 'core.fileMode', 'false');
    await fsp.mkdir(path.join(dir, 'tools', 'cmd'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'tools', 'cmd', 'halugraph-client'), '#!/usr/bin/env python3\n'); // 644 on disk
    await fsp.writeFile(path.join(dir, 'README.md'), 'r');
    expect(await git.commitAll('init', { executable: ['tools/cmd/halugraph-client', 'tools/cmd/missing', ''] })).toMatch(/^[0-9a-f]{40}$/);
    expect(rawGit(dir, env, 'ls-tree', 'HEAD', 'tools/cmd/halugraph-client')).toMatch(/^100755 /);
    expect(rawGit(dir, env, 'ls-tree', 'HEAD', 'README.md')).toMatch(/^100644 /);
    expect(rawGit(dir, env, 'status', '--porcelain')).toBe('');
    // later saves keep the mode
    await fsp.writeFile(path.join(dir, 'tools', 'cmd', 'halugraph-client'), '#!/usr/bin/env python3\n# v2\n');
    await git.commitAll('save');
    expect(rawGit(dir, env, 'ls-tree', 'HEAD', 'tools/cmd/halugraph-client')).toMatch(/^100755 /);
  });

  it("commitPaths with executable paths: 100755 in the commit, the user's staged and pending work untouched", async () => {
    const { dir, git, env } = await repo();
    rawGit(dir, env, 'config', 'core.fileMode', 'false');
    await fsp.writeFile(path.join(dir, 'base.txt'), 'v1');
    await git.commitAll('base');
    await fsp.writeFile(path.join(dir, 'base.txt'), 'v2'); // pending edit of the user
    await fsp.writeFile(path.join(dir, 'staged.txt'), 's');
    rawGit(dir, env, 'add', 'staged.txt'); // staged by the user: must stay staged, not committed
    await fsp.mkdir(path.join(dir, 'tools', 'cmd'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'tools', 'cmd', 'halugraph-client'), '#!/usr/bin/env python3\n');
    await fsp.writeFile(path.join(dir, 'AGENTS.md'), 'a');
    const sha = await git.commitPaths('halugraph: initialize project', ['tools/cmd/halugraph-client', 'AGENTS.md'], { executable: ['tools/cmd/halugraph-client', 'not-listed'] });
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(rawGit(dir, env, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort()).toEqual(['AGENTS.md', 'tools/cmd/halugraph-client']);
    expect(rawGit(dir, env, 'ls-tree', 'HEAD', 'tools/cmd/halugraph-client')).toMatch(/^100755 /);
    expect(rawGit(dir, env, 'log', '-1', '--format=%s')).toBe('halugraph: initialize project\n');
    expect(rawGit(dir, env, 'status', '--porcelain').split('\n').filter(Boolean).sort()).toEqual([' M base.txt', 'A  staged.txt']);
    // no temporary index is left in the git dir
    expect(fs.readdirSync(path.join(dir, '.git')).filter((n) => n.startsWith('halugraph-index'))).toEqual([]);
    // on an unborn branch too
    const fresh = await repo();
    rawGit(fresh.dir, fresh.env, 'config', 'core.fileMode', 'false');
    await fsp.writeFile(path.join(fresh.dir, 'run'), 'x');
    await fsp.writeFile(path.join(fresh.dir, 'mine.txt'), 'm');
    rawGit(fresh.dir, fresh.env, 'add', 'mine.txt');
    expect(await fresh.git.commitPaths('init', ['run'], { executable: ['run'] })).toMatch(/^[0-9a-f]{40}$/);
    expect(rawGit(fresh.dir, fresh.env, 'ls-tree', '--name-only', 'HEAD').trim()).toBe('run');
    expect(rawGit(fresh.dir, fresh.env, 'ls-tree', 'HEAD', 'run')).toMatch(/^100755 /);
    expect(rawGit(fresh.dir, fresh.env, 'status', '--porcelain').trim()).toBe('A  mine.txt');
  });

  it('a git binary whose path has spaces (C:\\Program Files\\Git\\cmd\\git.exe on Windows) works', async () => {
    const env = await gitEnv();
    let binary: string;
    if (WIN) {
      binary = execFileSync('where', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
    } else {
      const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      binary = path.join(await tmp('hlg git bin ü-'), 'my tools', 'git');
      await fsp.mkdir(path.dirname(binary));
      await fsp.symlink(real, binary);
    }
    const dir = await tmp();
    const git = new Git(dir, { env, binary });
    expect(await git.isAvailable()).toBe(true);
    await git.init();
    await fsp.writeFile(path.join(dir, 'x'), 'x');
    expect(await git.commitAll('x')).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe('nested project inside a parent repository', () => {
  it('commits and logs only the project folder', async () => {
    const env = await gitEnv();
    const parent = await tmp('hlg parent ü-');
    rawGit(parent, env, 'init', '-q');
    const root = path.join(parent, 'my project');
    await fsp.mkdir(root);
    await fsp.writeFile(path.join(parent, 'outside.txt'), 'o');
    rawGit(parent, env, 'add', 'outside.txt'); // staged by the user, must stay staged
    await fsp.writeFile(path.join(parent, 'untracked.txt'), 'u');
    await fsp.writeFile(path.join(root, 'inside.txt'), 'i');
    const git = new Git(root, { env });
    expect(await git.isRepo()).toBe(true);
    expect(await git.toplevel()).toBe(parent);
    const sha = await git.commitAll('project only');
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(rawGit(parent, env, 'show', '--name-only', '--format=', 'HEAD').trim()).toBe('my project/inside.txt');
    const status = rawGit(parent, env, 'status', '--porcelain');
    expect(status).toContain('A  outside.txt');
    expect(status).toContain('?? untracked.txt');
    // a parent commit that does not touch the project is not in the project's history
    rawGit(parent, env, '-c', 'user.name=u', '-c', 'user.email=u@x', 'commit', '-q', '-m', 'parent only');
    expect((await git.log()).map((c) => c.message)).toEqual(['project only']);
  });
});

describe('repository states and ignore rules', () => {
  it('a project that is its own repository can still save while a merge is in progress (concludes it)', async () => {
    const { dir, git, env } = await repo();
    const id = ['-c', 'user.name=u', '-c', 'user.email=u@x'];
    await fsp.writeFile(path.join(dir, 'f'), 'base\n');
    await git.commitAll('base');
    rawGit(dir, env, 'checkout', '-q', '-b', 'other');
    await fsp.writeFile(path.join(dir, 'f'), 'other\n');
    rawGit(dir, env, ...id, 'commit', '-q', '-am', 'other side');
    rawGit(dir, env, 'checkout', '-q', 'main');
    await fsp.writeFile(path.join(dir, 'f'), 'mine\n');
    rawGit(dir, env, ...id, 'commit', '-q', '-am', 'my side');
    expect(() => rawGit(dir, env, ...id, 'merge', '-q', 'other')).toThrow(); // conflict
    await fsp.writeFile(path.join(dir, 'f'), 'resolved\n');
    const sha = await git.commitAll('Save: graphs main');
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(rawGit(dir, env, 'rev-list', '--parents', '-n1', 'HEAD').trim().split(' ')).toHaveLength(3); // a merge commit
    expect(rawGit(dir, env, 'status', '--porcelain')).toBe('');
  });

  it('commitPaths during a merge in progress commits nothing and leaves the merge alone (git refuses partial commits there)', async () => {
    const { dir, git, env } = await repo();
    const id = ['-c', 'user.name=u', '-c', 'user.email=u@x'];
    await fsp.writeFile(path.join(dir, 'f'), 'base\n');
    await git.commitAll('base');
    rawGit(dir, env, 'checkout', '-q', '-b', 'other');
    await fsp.writeFile(path.join(dir, 'f'), 'other\n');
    rawGit(dir, env, ...id, 'commit', '-q', '-am', 'other side');
    rawGit(dir, env, 'checkout', '-q', 'main');
    await fsp.writeFile(path.join(dir, 'f'), 'mine\n');
    rawGit(dir, env, ...id, 'commit', '-q', '-am', 'my side');
    expect(() => rawGit(dir, env, ...id, 'merge', '-q', 'other')).toThrow(); // conflict
    const head = await git.head();
    await fsp.writeFile(path.join(dir, 'README.md'), 'restored');
    expect(await git.commitPaths('halugraph: initialize project', ['README.md'])).toBeNull();
    expect(await git.head()).toBe(head);
    expect(rawGit(dir, env, 'status', '--porcelain').split('\n').filter(Boolean).sort()).toEqual(['?? README.md', 'UU f']);
  });

  it('log at the repository top level shows the full history (also commits that touch no file)', async () => {
    const { dir, git, env } = await repo();
    await fsp.writeFile(path.join(dir, 'f'), 'x');
    await git.commitAll('first');
    rawGit(dir, env, '-c', 'user.name=u', '-c', 'user.email=u@x', 'commit', '-q', '--allow-empty', '-m', 'empty marker');
    expect((await git.log()).map((c) => c.message)).toEqual(['empty marker', 'first']);
  });

  it('isIgnored: true only when the enclosing repository ignores the project folder', async () => {
    const env = await gitEnv();
    const parent = await tmp('hlg-git-ign-');
    rawGit(parent, env, 'init', '-q');
    await fsp.writeFile(path.join(parent, '.gitignore'), 'ignored-dir/\n');
    await fsp.mkdir(path.join(parent, 'ignored-dir', 'proj'), { recursive: true });
    await fsp.mkdir(path.join(parent, 'kept dir'));
    expect(await new Git(path.join(parent, 'ignored-dir', 'proj'), { env }).isIgnored()).toBe(true);
    expect(await new Git(path.join(parent, 'kept dir'), { env }).isIgnored()).toBe(false);
    expect(await new Git(parent, { env }).isIgnored()).toBe(false);
    expect(await new Git(await tmp(), { env }).isIgnored()).toBe(false); // not a repository
    expect(await new Git(path.join(parent, 'missing'), { env }).isIgnored()).toBe(false);
  });

  it('respects an EMAIL from the environment instead of the fallback address', async () => {
    const { dir, git, env } = await repo();
    const withEmail = new Git(dir, { env: { ...env, EMAIL: 'artist@example.org' } });
    await fsp.writeFile(path.join(dir, 'a'), 'a');
    await withEmail.commitAll('x');
    expect(rawGit(dir, env, 'log', '-1', '--format=%an <%ae>').trim()).toBe(`${FALLBACK_NAME} <artist@example.org>`);
    await fsp.writeFile(path.join(dir, 'b'), 'b');
    await git.commitAll('y');
    expect(rawGit(dir, env, 'log', '-1', '--format=%ae').trim()).toBe(FALLBACK_EMAIL);
  });
});

describe('log', () => {
  it('returns newest first with sha, short sha, author and ISO date; respects limit', async () => {
    const { dir, git } = await repo('[user]\n\tname = Zoë Ünicode\n\temail = z@example.org\n');
    for (let i = 0; i < 5; i++) {
      await fsp.writeFile(path.join(dir, 'f'), String(i));
      await git.commitAll(`c${i}`);
    }
    const all = await git.log();
    expect(all.map((c) => c.message)).toEqual(['c4', 'c3', 'c2', 'c1', 'c0']);
    const top = all[0];
    expect(top.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(top.sha.startsWith(top.short)).toBe(true);
    expect(top.short.length).toBeGreaterThanOrEqual(7);
    expect(top.author).toBe('Zoë Ünicode');
    expect(Number.isNaN(Date.parse(top.date))).toBe(false);
    expect(top.sha).toBe(await git.head());
    expect((await git.log(2)).map((c) => c.message)).toEqual(['c4', 'c3']);
    expect(await git.log(0)).toEqual([]);
    expect(await git.log(-3)).toEqual([]);
    expect((await git.log(2.9)).length).toBe(2);
  });

  it('parses messages containing field / record separator lookalikes', async () => {
    const { dir, git } = await repo();
    const msg = 'weird \u001f unit \u001e record';
    await fsp.writeFile(path.join(dir, 'f'), 'x');
    await git.commitAll(msg);
    expect((await git.log())[0].message).toBe(msg);
  });
});

describe('error messages', () => {
  it('a failing commit hook is respected and reported readably (no identity -c noise)', async () => {
    const { dir, git, env } = await repo();
    const hook = path.join(dir, '.git', 'hooks', 'pre-commit');
    await fsp.writeFile(hook, '#!/bin/sh\necho "hook says no" >&2\nexit 1\n');
    await fsp.chmod(hook, 0o755);
    await fsp.writeFile(path.join(dir, 'a'), 'a');
    const err = await git.commitAll('blocked').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitError);
    expect((err as GitError).message).toMatch(/^git commit --quiet -m blocked failed \(exit 1\): hook says no/);
    expect(rawGit(dir, env, 'rev-list', '--all').trim()).toBe('');
  });

  it('names a missing project folder instead of blaming git', async () => {
    const env = await gitEnv();
    const err = await new Git(path.join(await tmp(), 'gone'), { env }).commitAll('x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitError);
    expect((err as GitError).message).toMatch(/does not exist/);
  });
});

describe('leaveUntracked (uploaded attachments that no saved graph references, spec §12)', () => {
  it('new files listed in leaveUntracked stay untracked; everything else is committed', async () => {
    const { dir, git, env } = await repo();
    fs.mkdirSync(path.join(dir, 'assets'));
    fs.writeFileSync(path.join(dir, 'graph.yml'), 'g');
    fs.writeFileSync(path.join(dir, 'assets', 'used.png'), 'u');
    fs.writeFileSync(path.join(dir, 'assets', 'unused ü [x].png'), 'n');
    const sha = await git.commitAll('save', { leaveUntracked: ['assets/unused ü [x].png'] });
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(rawGit(dir, env, '-c', 'core.quotepath=false', 'ls-files').trim().split('\n').sort()).toEqual(['assets/used.png', 'graph.yml']);
    expect(rawGit(dir, env, '-c', 'core.quotepath=false', 'status', '--porcelain').trim()).toBe('?? "assets/unused ü [x].png"');
  });

  it('works on an unborn branch and when nothing else changed (→ null)', async () => {
    const { dir, git, env } = await repo();
    fs.mkdirSync(path.join(dir, 'assets'));
    fs.writeFileSync(path.join(dir, 'assets', 'a.png'), 'a');
    expect(await git.commitAll('save', { leaveUntracked: ['assets/a.png'] })).toBeNull();
    expect(rawGit(dir, env, 'ls-files').trim()).toBe('');
    expect(rawGit(dir, env, 'status', '--porcelain').trim()).toBe('?? assets/');
  });

  it('files already tracked are never dropped (unreferenced but committed earlier: cleanup removes them)', async () => {
    const { dir, git, env } = await repo();
    fs.mkdirSync(path.join(dir, 'assets'));
    fs.writeFileSync(path.join(dir, 'assets', 'old.png'), 'o');
    await git.commitAll('first');
    fs.writeFileSync(path.join(dir, 'x.txt'), 'x');
    await git.commitAll('second', { leaveUntracked: ['assets/old.png'] });
    expect(rawGit(dir, env, 'ls-files').trim().split('\n').sort()).toEqual(['assets/old.png', 'x.txt']);
    expect(rawGit(dir, env, 'status', '--porcelain')).toBe('');
  });

  it('a file the user staged himself counts as tracked (left alone)', async () => {
    const { dir, git, env } = await repo();
    fs.mkdirSync(path.join(dir, 'assets'));
    fs.writeFileSync(path.join(dir, 'assets', 'mine.png'), 'm');
    rawGit(dir, env, 'add', 'assets/mine.png');
    fs.writeFileSync(path.join(dir, 'g.yml'), 'g');
    await git.commitAll('save', { leaveUntracked: ['assets/mine.png'] });
    expect(rawGit(dir, env, 'ls-files').trim().split('\n').sort()).toEqual(['assets/mine.png', 'g.yml']);
  });

  it('missing paths and many paths (chunked) are fine', async () => {
    const { dir, git, env } = await repo();
    fs.mkdirSync(path.join(dir, 'assets'));
    const many = Array.from({ length: 450 }, (_, i) => `assets/f${i}.bin`);
    for (const f of many) fs.writeFileSync(path.join(dir, f), f);
    fs.writeFileSync(path.join(dir, 'g.yml'), 'g');
    await git.commitAll('save', { leaveUntracked: [...many, 'assets/gone.bin'] });
    expect(rawGit(dir, env, 'ls-files').trim()).toBe('g.yml');
  });

  it('nested project: the held-back file is not committed into the parent repository either', async () => {
    const env = await gitEnv();
    const parent = await tmp('hlg-git-parent-');
    rawGit(parent, env, 'init', '-q');
    const root = path.join(parent, 'my project');
    fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(root, 'g.yml'), 'g');
    fs.writeFileSync(path.join(root, 'assets', 'unused.png'), 'u');
    fs.writeFileSync(path.join(root, 'assets', 'used.png'), 'u2');
    const git = new Git(root, { env });
    await git.commitAll('save', { leaveUntracked: ['assets/unused.png'] });
    expect(rawGit(parent, env, 'ls-files').trim().split('\n').sort()).toEqual(['my project/assets/used.png', 'my project/g.yml']);
  });

  it('uncommitted() lists what no commit has below the given paths, in a project inside a larger repository too', async () => {
    const env = await gitEnv();
    const parent = await tmp();
    rawGit(parent, env, 'init', '-q');
    const root = path.join(parent, 'my prójekt');
    for (const [file, text] of [['graphs/a.yml', 'a'], ['graphs/old.yml', 'o'], ['.hlg', 'h'], ['app.txt', 'x']]) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    const git = new Git(root, { env });
    const paths = ['graphs', 'nodes', '.hlg'];
    expect([...(await git.uncommitted(paths))].sort()).toEqual(['.hlg', 'graphs/a.yml', 'graphs/old.yml']);
    await git.commitAll('save');
    expect(await git.uncommitted(paths)).toEqual(new Set());
    fs.writeFileSync(path.join(root, 'app.txt'), 'y');
    fs.writeFileSync(path.join(parent, 'other.txt'), 'y');
    fs.renameSync(path.join(root, 'graphs/old.yml'), path.join(root, 'graphs/new ü.yml'));
    fs.writeFileSync(path.join(root, 'graphs/a.yml'), 'b');
    expect([...(await git.uncommitted(paths))].sort()).toEqual(['graphs/a.yml', 'graphs/new ü.yml', 'graphs/old.yml']);
    expect(await new Git(await tmp(), { env }).uncommitted(paths)).toEqual(new Set());
  });

  it('tracked() lists which of the given paths git tracks (literal pathspecs)', async () => {
    const { dir, git } = await repo();
    fs.mkdirSync(path.join(dir, 'assets'));
    fs.writeFileSync(path.join(dir, 'assets', 'a [1].png'), 'a');
    fs.writeFileSync(path.join(dir, 'assets', 'b.png'), 'b');
    await git.commitAll('first', { leaveUntracked: ['assets/b.png'] });
    expect([...(await git.tracked(['assets/a [1].png', 'assets/b.png', 'assets/*', 'assets/missing.png']))]).toEqual(['assets/a [1].png']);
    expect(await git.tracked([])).toEqual(new Set());
    const outside = await tmp();
    expect(await new Git(outside, { env: await gitEnv() }).tracked(['x'])).toEqual(new Set());
  });
});

describe("(plugins) Claude Code's personal files never reach a save (spec §2, §5 Git)", () => {
  const LOCAL = '.claude/settings.local.json';
  const NOTES = 'CLAUDE.local.md';
  const write = async (root: string, rel: string, text: string) => {
    await fsp.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fsp.writeFile(path.join(root, rel), text);
  };

  it('are the two files of spec §2 (project-relative)', () => {
    expect(PERSONAL_FILES).toEqual(['.claude/settings.local.json', 'CLAUDE.local.md']);
  });

  it('new and untracked: commitAll leaves both out (they stay untracked); the rest of .claude/ is committed', async () => {
    const { dir, git, env } = await repo();
    await write(dir, LOCAL, '{"permissions":{"allow":["Bash(x)"]}}');
    await write(dir, NOTES, '# my notes');
    await write(dir, '.claude/settings.json', '{}');
    await write(dir, '.claude/skills/hlg-x/SKILL.md', 'skill');
    await write(dir, 'a.txt', 'a');
    expect(await git.commitAll('save')).not.toBeNull();
    expect(rawGit(dir, env, 'ls-files').trim().split('\n').sort()).toEqual(['.claude/settings.json', '.claude/skills/hlg-x/SKILL.md', 'a.txt']);
    const status = rawGit(dir, env, 'status', '--porcelain', '--untracked-files=all');
    expect(status).toContain(`?? ${LOCAL}`);
    expect(status).toContain(`?? ${NOTES}`);
    // only the personal files changed: nothing to commit
    await write(dir, LOCAL, '{"changed":true}');
    expect(await git.commitAll('again')).toBeNull();
  });

  it('tracked by an older project and modified: the change stays unstaged, the rest is committed', async () => {
    const { dir, git, env } = await repo();
    await write(dir, LOCAL, 'v1');
    await write(dir, NOTES, 'n1');
    rawGit(dir, env, 'add', '-f', '--', LOCAL, NOTES); // an older project saved them (before this rule)
    rawGit(dir, env, '-c', 'user.name=u', '-c', 'user.email=u@x', 'commit', '-q', '-m', 'old save');
    await write(dir, LOCAL, 'v2');
    await write(dir, NOTES, 'n2');
    await write(dir, 'graph.yml', 'g');
    const sha = await git.commitAll('save');
    expect(rawGit(dir, env, 'show', '--name-only', '--format=', sha!).trim()).toBe('graph.yml');
    expect(rawGit(dir, env, 'show', `HEAD:${LOCAL}`)).toBe('v1');
    expect(rawGit(dir, env, 'show', `HEAD:${NOTES}`)).toBe('n1');
    const status = rawGit(dir, env, 'status', '--porcelain');
    expect(status).toContain(` M ${LOCAL}`); // unstaged
    expect(status).toContain(` M ${NOTES}`);
    expect(rawGit(dir, env, 'diff', '--cached', '--name-only')).toBe('');
  });

  it('tracked and deleted: the deletion is not committed either', async () => {
    const { dir, git, env } = await repo();
    await write(dir, LOCAL, 'v1');
    await write(dir, NOTES, 'n1');
    rawGit(dir, env, 'add', '-f', '--', LOCAL, NOTES);
    rawGit(dir, env, '-c', 'user.name=u', '-c', 'user.email=u@x', 'commit', '-q', '-m', 'old save');
    await fsp.rm(path.join(dir, LOCAL));
    await fsp.rm(path.join(dir, NOTES));
    expect(await git.commitAll('save')).toBeNull();
    expect(rawGit(dir, env, 'ls-files').trim().split('\n').sort()).toEqual([LOCAL, NOTES].sort());
  });

  it('only those exact paths: a settings.local.json elsewhere, another name, other letter case are saved', async () => {
    const { dir, git, env } = await repo();
    for (const rel of ['sub/.claude/settings.local.json', '.claude/settings.local.json.bak', 'notes/CLAUDE.local.md', 'CLAUDE.md', '.claude/settings.local']) await write(dir, rel, 'x');
    await git.commitAll('save');
    expect(rawGit(dir, env, 'ls-files').trim().split('\n').sort()).toEqual(['.claude/settings.local', '.claude/settings.local.json.bak', 'CLAUDE.md', 'notes/CLAUDE.local.md', 'sub/.claude/settings.local.json']);
  });

  it('a project nested in a larger repository (a space and non-ASCII in its folder): the paths are relative to the project', async () => {
    const env = await gitEnv();
    const parent = await tmp('hlg parent ü-');
    rawGit(parent, env, 'init', '-q');
    const root = path.join(parent, 'my prøject ✨');
    await write(root, 'inside.txt', 'i');
    await write(root, LOCAL, 'v1');
    await write(root, NOTES, 'n1');
    await write(parent, LOCAL, 'the parent repository\'s own (not this project\'s)');
    const git = new Git(root, { env });
    await git.commitAll('first');
    const files = () => rawGit(parent, env, '-c', 'core.quotepath=false', 'ls-files').trim().split('\n').sort();
    expect(files()).toEqual(['my prøject ✨/inside.txt']);
    // tracked by an older save, then changed: the change is not committed
    rawGit(parent, env, 'add', '-f', '--', `my prøject ✨/${LOCAL}`);
    rawGit(parent, env, '-c', 'user.name=u', '-c', 'user.email=u@x', 'commit', '-q', '-m', 'old save');
    await write(root, LOCAL, 'v2');
    await write(root, 'inside.txt', 'i2');
    const sha = await git.commitAll('second');
    expect(rawGit(parent, env, '-c', 'core.quotepath=false', 'show', '--name-only', '--format=', sha!).trim()).toBe('my prøject ✨/inside.txt');
    expect(rawGit(parent, env, 'show', `HEAD:my prøject ✨/${LOCAL}`)).toBe('v1');
  });

  it('a project that ignores them (the template\'s .gitignore, or info/exclude after the start hook): Save works, they stay untracked', async () => {
    for (const how of ['.gitignore', 'info/exclude'] as const) {
      const { dir, git, env } = await repo();
      if (how === '.gitignore') await write(dir, '.gitignore', `node_modules/\n${LOCAL}\n${NOTES}\n`);
      else await git.ensurePersonalExcludes();
      await write(dir, LOCAL, '{"permissions":{"allow":["Bash(npm run build)"]}}'); // Claude Code's "don't ask again"
      await write(dir, NOTES, '# mine');
      await write(dir, '.claude/settings.json', '{}');
      await write(dir, 'graphs/main.yml', 'g');
      const sha = await git.commitAll('save');
      expect(sha, how).toMatch(/^[0-9a-f]{40}$/);
      expect(rawGit(dir, env, 'ls-files').trim().split('\n').filter((f) => f !== '.gitignore').sort(), how).toEqual(['.claude/settings.json', 'graphs/main.yml']);
      await write(dir, LOCAL, '{"changed":true}');
      expect(await git.commitAll('again'), how).toBeNull();
    }
  });

  it('.claude as a symbolic link (POSIX; Windows: a junction) or as a submodule: Save works as before', async () => {
    const env = await gitEnv();
    // a link to a folder outside the project
    {
      const { dir, git } = await repo();
      const target = await tmp('hlg-git-claude-target-');
      await write(target, 'settings.local.json', 'x');
      await write(target, 'settings.json', '{}');
      await fsp.symlink(target, path.join(dir, '.claude'), WIN ? 'junction' : 'dir');
      await write(dir, NOTES, 'n');
      await write(dir, 'a.txt', 'a');
      expect(await git.commitAll('save')).toMatch(/^[0-9a-f]{40}$/);
      expect(rawGit(dir, env, 'ls-files', '--', 'a.txt', NOTES).trim()).toBe('a.txt');
    }
    // a submodule
    {
      const source = await tmp('hlg-git-claude-sub-');
      rawGit(source, env, 'init', '-q');
      await write(source, 'settings.json', '{}');
      rawGit(source, env, 'add', '-A');
      rawGit(source, env, '-c', 'user.name=u', '-c', 'user.email=u@x', 'commit', '-q', '-m', 'sub');
      const { dir, git } = await repo();
      rawGit(dir, env, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, '.claude');
      await write(dir, LOCAL, 'x'); // inside the submodule's work tree
      await write(dir, NOTES, 'n');
      await write(dir, 'a.txt', 'a');
      const sha = await git.commitAll('save');
      expect(sha).toMatch(/^[0-9a-f]{40}$/);
      expect(rawGit(dir, env, 'ls-files', '--', 'a.txt', NOTES, '.gitmodules').trim().split('\n').sort()).toEqual(['.gitmodules', 'a.txt']);
    }
  });

  describe('one rule in a root and in a nested project: a save never commits their content (added or changed), but does commit their removal from the index', () => {
    /** A project at `root` (its own repository, or `my project ✨` inside a parent) that tracks both files (an older save). */
    async function older(nested: boolean) {
      const env = await gitEnv();
      const top = await tmp(nested ? 'hlg-git-rule-parent-' : 'hlg-git-rule-');
      rawGit(top, env, 'init', '-q');
      const root = nested ? path.join(top, 'my project ✨') : top;
      const prefix = nested ? 'my project ✨/' : '';
      await write(root, LOCAL, 'v1');
      await write(root, NOTES, 'n1');
      await write(root, 'a.txt', 'a');
      rawGit(top, env, 'add', '-A');
      rawGit(top, env, '-c', 'user.name=u', '-c', 'user.email=u@x', 'commit', '-q', '-m', 'old save');
      const git = new Git(root, { env });
      const show = (rel: string) => rawGit(top, env, 'show', `HEAD:${prefix}${rel}`);
      const inHead = (rel: string) => rawGit(top, env, '-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').includes(prefix + rel);
      const staged = () => rawGit(top, env, '-c', 'core.quotepath=false', 'diff', '--cached', '--name-only');
      return { env, top, root, prefix, git, show, inHead, staged };
    }

    for (const nested of [false, true]) {
      const where = nested ? 'nested' : 'root';

      it(`${where}: a change the user (or an agent) staged is not committed; the working tree keeps it`, async () => {
        const w = await older(nested);
        await write(w.root, LOCAL, 'v2');
        await write(w.root, NOTES, 'n2');
        rawGit(w.root, w.env, 'add', '-f', '--', LOCAL, NOTES);
        await write(w.root, 'a.txt', 'a2');
        const sha = await w.git.commitAll('save');
        expect(rawGit(w.top, w.env, '-c', 'core.quotepath=false', 'show', '--name-only', '--format=', sha!).trim()).toBe(`${w.prefix}a.txt`);
        expect(w.show(LOCAL)).toBe('v1');
        expect(w.show(NOTES)).toBe('n1');
        expect(fs.readFileSync(path.join(w.root, LOCAL), 'utf8')).toBe('v2');
        expect(w.staged()).toBe('');
      });

      it(`${where}: a new one the user staged (git add -f) is not committed and is untracked again`, async () => {
        const w = await older(nested);
        rawGit(w.root, w.env, 'rm', '-q', '--cached', '--', LOCAL, NOTES);
        rawGit(w.root, w.env, '-c', 'user.name=u', '-c', 'user.email=u@x', 'commit', '-q', '-m', 'stop tracking');
        rawGit(w.root, w.env, 'add', '-f', '--', LOCAL, NOTES);
        await write(w.root, 'a.txt', 'a2');
        await w.git.commitAll('save');
        expect(w.inHead(LOCAL)).toBe(false);
        expect(w.inHead(NOTES)).toBe(false);
        expect(w.staged()).toBe('');
      });

      it(`${where}: "git rm --cached <file>" (the docs' way to stop tracking one) is committed by the next save; the file stays on disk`, async () => {
        const w = await older(nested);
        rawGit(w.root, w.env, 'rm', '-q', '--cached', '--', LOCAL, NOTES);
        const sha = await w.git.commitAll('save');
        expect(sha).toMatch(/^[0-9a-f]{40}$/);
        expect(w.inHead(LOCAL)).toBe(false);
        expect(w.inHead(NOTES)).toBe(false);
        expect(fs.existsSync(path.join(w.root, LOCAL))).toBe(true);
        expect(w.staged()).toBe('');
        // and the next save does not add them back
        await write(w.root, LOCAL, 'v3');
        expect(await w.git.commitAll('again')).toBeNull();
        expect(w.inHead(LOCAL)).toBe(false);
      });
    }

    it('nested: what the user staged outside the project stays staged and out of the commit', async () => {
      const w = await older(true);
      await write(w.top, 'outside.txt', 'o');
      rawGit(w.top, w.env, 'add', 'outside.txt');
      rawGit(w.root, w.env, 'rm', '-q', '--cached', '--', LOCAL);
      await write(w.root, 'a.txt', 'a2');
      const sha = await w.git.commitAll('save');
      expect(rawGit(w.top, w.env, '-c', 'core.quotepath=false', 'show', '--name-status', '--format=', sha!).trim().split('\n').sort()).toEqual([`D\tmy project ✨/${LOCAL}`, 'M\tmy project ✨/a.txt']);
      expect(w.staged().trim()).toBe('outside.txt');
    });

    describe('nested: the commit through a temporary index holds the real index\'s lock from read-tree to the commit', () => {
      /** The git dir's halugraph leftovers: temporary indexes and the real index's lock. */
      const leftovers = (top: string, env: NodeJS.ProcessEnv) => {
        const gitDir = rawGit(top, env, 'rev-parse', '--absolute-git-dir').trim();
        return fs.readdirSync(gitDir).filter((f) => f.startsWith('halugraph-index') || f === 'index.lock');
      };

      it('a commit that lands while the save builds its temporary index is refused (index.lock), never reverted', async () => {
        const w = await older(true);
        await write(w.root, 'a.txt', 'a2');
        const git = w.git as unknown as { run: (args: string[], opts?: unknown) => Promise<unknown> };
        const run = git.run.bind(git);
        let injected: string | null = null;
        git.run = async (args, opts) => {
          const r = await run(args, opts);
          if (injected === null && args[0] === 'read-tree') {
            await write(w.top, 'outside.txt', 'the user\'s commit');
            try {
              rawGit(w.top, w.env, 'add', 'outside.txt');
              rawGit(w.top, w.env, '-c', 'user.name=u', '-c', 'user.email=u@x', 'commit', '-q', '-m', 'user', '--', 'outside.txt');
              injected = 'committed';
            } catch (e) {
              injected = String((e as { stderr?: unknown }).stderr ?? e);
            }
          }
          return r;
        };
        const sha = await w.git.commitAll('save');
        expect(injected).toMatch(/index\.lock/);
        // the save's commit changes the project only, and nothing committed meanwhile went missing
        expect(rawGit(w.top, w.env, '-c', 'core.quotepath=false', 'diff', '--name-only', `${sha}~1`, sha!).trim()).toBe('my project ✨/a.txt');
        expect(rawGit(w.top, w.env, 'log', '--format=%s').trim().split('\n')).toEqual(['save', 'old save']);
        expect(leftovers(w.top, w.env)).toEqual([]);
      });

      it('two nested projects of one repository saving at the same time: every save stays in HEAD (15 rounds)', async () => {
        const w = await older(true);
        const other = path.join(w.top, 'other project');
        await write(other, 'b.txt', 'b0');
        rawGit(w.top, w.env, 'add', '-A');
        rawGit(w.top, w.env, '-c', 'user.name=u', '-c', 'user.email=u@x', 'commit', '-q', '-m', 'other');
        const lost: number[] = [];
        for (let i = 1; i <= 15; i++) {
          await write(w.root, 'a.txt', `a${i}`);
          await write(other, 'b.txt', `b${i}`);
          await Promise.all([w.git.commitAll(`mine ${i}`), new Git(other, { env: w.env }).commitAll(`other ${i}`)]);
          if (w.show('a.txt') !== `a${i}` || rawGit(w.top, w.env, 'show', 'HEAD:other project/b.txt') !== `b${i}`) lost.push(i);
        }
        expect(lost, 'rounds where HEAD lost a save').toEqual([]);
        expect(w.staged()).toBe('');
        expect(leftovers(w.top, w.env)).toEqual([]);
      });

      it('a failing pre-commit hook: the save fails, the lock and the temporary index are gone; the next save works', async () => {
        const w = await older(true);
        const hook = path.join(w.top, '.git', 'hooks', 'pre-commit');
        await write(path.dirname(hook), 'pre-commit', '#!/bin/sh\necho "hook says no" >&2\nexit 1\n');
        await fsp.chmod(hook, 0o755);
        await write(w.root, 'a.txt', 'a2');
        const err = await w.git.commitAll('save').catch((e: unknown) => e);
        expect(err).toBeInstanceOf(GitError);
        expect((err as GitError).message).toContain('hook says no');
        expect(leftovers(w.top, w.env)).toEqual([]);
        await fsp.rm(hook);
        expect(await w.git.commitAll('save')).toMatch(/^[0-9a-f]{40}$/);
        expect(leftovers(w.top, w.env)).toEqual([]);
      });

      it('the temporary index is removed after every save (and an init with executables in an existing repository)', async () => {
        const w = await older(true);
        for (let i = 0; i < 3; i++) {
          await write(w.root, 'a.txt', `a${i}`);
          await w.git.commitAll(`save ${i}`);
          expect(leftovers(w.top, w.env), `save ${i}`).toEqual([]);
        }
        const { dir, git, env } = await repo();
        await write(dir, 'tool.sh', '#!/bin/sh\n');
        await git.commitPaths('init', ['tool.sh'], { executable: ['tool.sh'] });
        expect(leftovers(dir, env)).toEqual([]);
      });

      it('a lock is never removed automatically, ours included (as git): the save waits, then fails naming the file and who left it', async () => {
        const w = await older(true);
        const lock = path.join(w.top, '.git', 'index.lock');
        const gone = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' }).pid!; // a pid that ran and ended
        const cases: [string, string, RegExp][] = [
          ['a halugraph that stopped', `${INDEX_LOCK_MARKER} pid=${gone} host=${os.hostname()} token=dead\n`, new RegExp(`left by a halugraph that stopped \\(pid ${gone}\\).*delete it when no git command and no halugraph runs in this repository`)],
          ['a halugraph that runs', `${INDEX_LOCK_MARKER} pid=${process.pid} host=${os.hostname()} token=alive\n`, new RegExp(`halugraph \\(pid ${process.pid}\\) is saving in this repository`)],
          ['a halugraph on another computer', `${INDEX_LOCK_MARKER} pid=${gone} host=elsewhere.example token=x\n`, /halugraph on elsewhere\.example \(pid \d+\) holds it/],
          ["git's own", 'DIRC', /Another git process seems to be running in this repository/],
        ];
        await write(w.root, 'a.txt', 'a2');
        for (const [who, text, says] of cases) {
          await fsp.writeFile(lock, text);
          const err = await w.git.commitAll('save').catch((e: unknown) => e);
          expect(err, who).toBeInstanceOf(GitError);
          expect((err as GitError).message, who).toMatch(/Unable to create '[^']*index\.lock': File exists/);
          expect((err as GitError).message, who).toMatch(says);
          expect(await fsp.readFile(lock, 'utf8'), `${who}: never removed`).toBe(text);
        }
        await fsp.rm(lock);
        expect(await w.git.commitAll('save')).toMatch(/^[0-9a-f]{40}$/);
      }, 60_000);

      it('also where the save takes the lock itself (the nested commit): a lock of a halugraph that stopped is waited for and named, never removed', async () => {
        const w = await older(true);
        const lock = path.join(w.top, '.git', 'index.lock');
        const gone = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' }).pid!;
        const dead = `${INDEX_LOCK_MARKER} pid=${gone} host=${os.hostname()} token=dead\n`;
        await write(w.root, 'a.txt', 'a2');
        const git = w.git as unknown as { run: (args: string[], opts?: unknown) => Promise<unknown> };
        const run = git.run.bind(git);
        git.run = async (args, opts) => {
          // the lock appears after the add, when the nested commit asks where the index is (withIndexLock's first step)
          if (args.includes('--git-path') && args.includes('index')) await fsp.writeFile(lock, dead);
          return run(args, opts);
        };
        const err = await w.git.commitAll('save').catch((e: unknown) => e);
        expect(err).toBeInstanceOf(GitError);
        expect((err as GitError).message).toMatch(new RegExp(`left by a halugraph that stopped \\(pid ${gone}\\)`));
        expect(await fsp.readFile(lock, 'utf8')).toBe(dead);
        await fsp.rm(lock);
      }, 30_000);

      it('the lock race of round 3 cannot corrupt the index: a stale lock deleted by hand while the save waits, then git commit (a slow hook) takes it — the save waits for that commit', async () => {
        const w = await older(true);
        const lock = path.join(w.top, '.git', 'index.lock');
        const gone = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' }).pid!;
        await write(w.root, 'a.txt', 'a2');
        await write(w.top, 'outside.txt', 'the user\'s');
        rawGit(w.top, w.env, 'add', 'outside.txt');
        await fsp.writeFile(lock, `${INDEX_LOCK_MARKER} pid=${gone} host=${os.hostname()} token=dead\n`);
        const save = w.git.commitAll('save').then((sha) => sha, (e: unknown) => e);
        await new Promise((r) => setTimeout(r, 250)); // the save is waiting for the lock
        await fsp.rm(lock); // the user follows git's advice …
        await write(path.join(w.top, '.git', 'hooks'), 'pre-commit', '#!/bin/sh\nsleep 1\n');
        await fsp.chmod(path.join(w.top, '.git', 'hooks', 'pre-commit'), 0o755);
        const user = spawn('git', ['-c', 'user.name=u', '-c', 'user.email=u@x', 'commit', '-q', '-m', 'user', '--', 'outside.txt'], { cwd: w.top, env: w.env, stdio: 'ignore' });
        const userCode = await new Promise<number | null>((r) => user.once('exit', r)); // … and commits, holding git's lock
        expect(userCode).toBe(0);
        const result = await save;
        expect(result).toMatch(/^[0-9a-f]{40}$/);
        const index = await fsp.readFile(path.join(w.top, '.git', 'index'));
        expect(index.subarray(0, 4).toString('latin1')).toBe('DIRC'); // never our marker
        expect(rawGit(w.top, w.env, 'log', '--format=%s').trim().split('\n')).toEqual(['save', 'user', 'old save']);
        expect(rawGit(w.top, w.env, 'show', 'HEAD:outside.txt')).toBe('the user\'s');
        expect(fs.existsSync(lock)).toBe(false);
      }, 30_000);

      it("our finally releases only our own lock: a lock that someone replaced meanwhile is left alone", async () => {
        const w = await older(true);
        const lock = path.join(w.top, '.git', 'index.lock');
        await write(w.root, 'a.txt', 'a2');
        const git = w.git as unknown as { run: (args: string[], opts?: unknown) => Promise<unknown> };
        const run = git.run.bind(git);
        git.run = async (args, opts) => {
          const r = await run(args, opts);
          if (args[0] === 'read-tree') await fsp.writeFile(lock, 'DIRC another process'); // ours deleted by hand, another took it
          return r;
        };
        await w.git.commitAll('save');
        expect(await fsp.readFile(lock, 'utf8')).toBe('DIRC another process');
        await fsp.rm(lock);
      });

      it("commitPaths' temporary-index commit (init in an existing repository, with executables) holds the lock too: a commit landing meanwhile is refused, never reverted", async () => {
        const { dir, env } = await repo();
        await write(dir, 'old.txt', 'o');
        rawGit(dir, env, 'add', '-A');
        rawGit(dir, env, '-c', 'user.name=u', '-c', 'user.email=u@x', 'commit', '-q', '-m', 'first');
        const git = new Git(dir, { env });
        await write(dir, 'tool.sh', '#!/bin/sh\n');
        const seam = git as unknown as { run: (args: string[], opts?: unknown) => Promise<unknown> };
        const run = seam.run.bind(seam);
        let injected: string | null = null;
        seam.run = async (args, opts) => {
          const r = await run(args, opts);
          if (injected === null && args[0] === 'read-tree') {
            await write(dir, 'other.txt', 'the user\'s');
            try {
              rawGit(dir, env, 'add', 'other.txt');
              rawGit(dir, env, '-c', 'user.name=u', '-c', 'user.email=u@x', 'commit', '-q', '-m', 'user', '--', 'other.txt');
              injected = 'committed';
            } catch (e) {
              injected = String((e as { stderr?: unknown }).stderr ?? e);
            }
          }
          return r;
        };
        const sha = await git.commitPaths('init', ['tool.sh'], { executable: ['tool.sh'] });
        expect(injected).toMatch(/index\.lock/);
        expect(rawGit(dir, env, 'diff', '--name-only', `${sha}~1`, sha!).trim()).toBe('tool.sh');
        expect(rawGit(dir, env, 'ls-files', '-s', '--', 'tool.sh').startsWith('100755')).toBe(true);
      });
    });

    it('nested: during a merge the save fails as before (git refuses partial commits) and changes nothing', async () => {
      const w = await older(true);
      const id = ['-c', 'user.name=u', '-c', 'user.email=u@x'];
      rawGit(w.top, w.env, 'checkout', '-q', '-b', 'other');
      await write(w.top, 'outside.txt', 'theirs');
      rawGit(w.top, w.env, 'add', 'outside.txt');
      rawGit(w.top, w.env, ...id, 'commit', '-q', '-m', 'theirs');
      rawGit(w.top, w.env, 'checkout', '-q', '-');
      await write(w.top, 'outside.txt', 'ours');
      rawGit(w.top, w.env, 'add', 'outside.txt');
      rawGit(w.top, w.env, ...id, 'commit', '-q', '-m', 'ours');
      expect(() => rawGit(w.top, w.env, ...id, 'merge', '-q', 'other')).toThrow(); // a conflict: the merge stays open
      const head = rawGit(w.top, w.env, 'rev-parse', 'HEAD');
      await write(w.root, 'a.txt', 'a2');
      await expect(w.git.commitAll('save')).rejects.toBeInstanceOf(GitError);
      expect(rawGit(w.top, w.env, 'rev-parse', 'HEAD')).toBe(head);
      expect(fs.existsSync(path.join(w.top, '.git', 'MERGE_HEAD'))).toBe(true);
    });
  });

  it('a GIT_LITERAL_PATHSPECS=1 of the environment neither breaks a save nor lets them in', async () => {
    const { dir, env } = await repo();
    const git = new Git(dir, { env: { ...env, GIT_LITERAL_PATHSPECS: '1', GIT_ICASE_PATHSPECS: '1' } });
    await write(dir, LOCAL, 'x');
    await write(dir, 'a.txt', 'a');
    expect(await git.commitAll('save')).not.toBeNull();
    expect(rawGit(dir, env, 'ls-files').trim()).toBe('a.txt');
  });

  it('commitPaths (init in an existing repository) is unchanged: it commits exactly the paths it is given', async () => {
    const { dir, git, env } = await repo();
    await write(dir, 'a.txt', 'a');
    await write(dir, LOCAL, 'x');
    await git.commitPaths('init', ['a.txt']);
    expect(rawGit(dir, env, 'ls-files').trim()).toBe('a.txt');
  });

  describe('ensurePersonalExcludes: both paths in the repository\'s info/exclude (an older project shows no change for them)', () => {
    const exclude = (dir: string, env: NodeJS.ProcessEnv) => path.resolve(dir, rawGit(dir, env, 'rev-parse', '--git-path', 'info/exclude').trim());

    it('adds them once (idempotent), anchored at the top level; git then ignores both, nothing else', async () => {
      const { dir, git, env } = await repo();
      await write(dir, LOCAL, 'x');
      await write(dir, NOTES, 'n');
      await write(dir, '.claude/settings.json', '{}');
      const before = fs.readFileSync(exclude(dir, env), 'utf8'); // git init's sample comments
      expect(await git.ensurePersonalExcludes()).toEqual(['/.claude/settings.local.json', '/CLAUDE.local.md']);
      const after = fs.readFileSync(exclude(dir, env), 'utf8');
      expect(after.startsWith(before)).toBe(true); // the file's own lines unchanged
      expect(after.slice(before.length).split('\n').filter((l) => l && !l.startsWith('#'))).toEqual(['/.claude/settings.local.json', '/CLAUDE.local.md']);
      expect(await git.ensurePersonalExcludes()).toEqual([]);
      expect(fs.readFileSync(exclude(dir, env), 'utf8')).toBe(after);
      expect(rawGit(dir, env, 'status', '--porcelain', '--untracked-files=all')).toBe('?? .claude/settings.json\n');
      for (const rel of [LOCAL, NOTES]) expect(() => rawGit(dir, env, 'check-ignore', '-q', '--', rel), rel).not.toThrow();
    });

    it('adds only what is missing; an existing file without a final line break and with CRLF line endings keeps them', async () => {
      const { dir, git, env } = await repo();
      const file = exclude(dir, env);
      fs.writeFileSync(file, '# mine\r\n*.tmp\r\n/CLAUDE.local.md');
      expect(await git.ensurePersonalExcludes()).toEqual(['/.claude/settings.local.json']);
      const text = fs.readFileSync(file, 'utf8');
      expect(text.startsWith('# mine\r\n*.tmp\r\n/CLAUDE.local.md\r\n')).toBe(true);
      expect(text.endsWith('/.claude/settings.local.json\r\n')).toBe(true);
      expect(text.replace(/\r\n/g, '')).not.toContain('\n'); // every line ends with CRLF, like the file's own
      expect(await git.ensurePersonalExcludes()).toEqual([]);
    });

    it('creates info/exclude (and info/) when git init made none', async () => {
      const { dir, git, env } = await repo();
      const file = exclude(dir, env);
      await fsp.rm(path.dirname(file), { recursive: true, force: true });
      expect(await git.ensurePersonalExcludes()).toEqual(['/.claude/settings.local.json', '/CLAUDE.local.md']);
      expect(fs.readFileSync(file, 'utf8')).toMatch(/\n\/\.claude\/settings\.local\.json\n\/CLAUDE\.local\.md\n$/);
    });

    it('a nested project: its prefix (a space, non-ASCII and glob characters escaped); the parent\'s own files stay saveable', async () => {
      const env = await gitEnv();
      const parent = await tmp('hlg-git-excl-');
      rawGit(parent, env, 'init', '-q');
      const name = WIN ? 'art [1] ✨ ü' : 'art [1] *? ✨ ü';
      const root = path.join(parent, 'works', name);
      await write(root, LOCAL, 'x');
      await write(root, NOTES, 'n');
      await write(parent, LOCAL, 'p');
      await write(parent, `works/${NOTES}`, 'w');
      const git = new Git(root, { env });
      const added = await git.ensurePersonalExcludes();
      expect(added).toEqual([excludeLine(`works/${name}/`, LOCAL), excludeLine(`works/${name}/`, NOTES)]);
      expect(added[0]).toBe(WIN ? '/works/art \\[1] ✨ ü/.claude/settings.local.json' : '/works/art \\[1] \\*\\? ✨ ü/.claude/settings.local.json');
      for (const rel of [LOCAL, NOTES]) expect(() => rawGit(root, env, 'check-ignore', '-q', '--', rel), rel).not.toThrow();
      const status = rawGit(parent, env, '-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all');
      expect(status).toContain(`?? ${LOCAL}`);
      expect(status).toContain(`?? works/${NOTES}`);
      expect(status).not.toContain(name);
      expect(await git.ensurePersonalExcludes()).toEqual([]);
    });

    it.skipIf(WIN)('(POSIX; Windows names cannot hold a line break — excludeLine\'s pure case covers both) a folder name with a line break: no line for it, the rest of the file unchanged', async () => {
      const env = await gitEnv();
      const parent = await tmp('hlg-git-nl-');
      rawGit(parent, env, 'init', '-q');
      const root = path.join(parent, 'two\nlines');
      await fsp.mkdir(root);
      const file = path.join(parent, '.git', 'info', 'exclude');
      const before = fs.readFileSync(file, 'utf8');
      expect(await new Git(root, { env }).ensurePersonalExcludes()).toEqual([]);
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
    });

    it('no repository, a missing folder → nothing (no .git created)', async () => {
      const env = await gitEnv();
      const dir = await tmp();
      expect(await new Git(dir, { env }).ensurePersonalExcludes()).toEqual([]);
      expect(fs.existsSync(path.join(dir, '.git'))).toBe(false);
      expect(await new Git(path.join(dir, 'missing'), { env }).ensurePersonalExcludes()).toEqual([]);
    });

    it('a linked worktree: the repository\'s shared info/exclude', async () => {
      const { dir, git, env } = await repo();
      await write(dir, 'a.txt', 'a');
      await git.commitAll('first');
      const wt = path.join(await tmp('hlg-git-wt-'), 'wt');
      rawGit(dir, env, 'worktree', 'add', '-q', '--detach', wt);
      expect(await new Git(wt, { env }).ensurePersonalExcludes()).toEqual(['/.claude/settings.local.json', '/CLAUDE.local.md']);
      expect(await git.ensurePersonalExcludes()).toEqual([]); // the same file
      expect(fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8')).toContain('/CLAUDE.local.md');
    });

    it("the server's start hook (server.ts): a project made before the rule gets both lines once, at every start", async () => {
      const { startServer } = await import('./server');
      const { dir, env } = await repo();
      await write(dir, '.hlg', 'name: older project\n'); // a project already: no init
      const savedHome = process.env.HALUGRAPH_HOME;
      process.env.HALUGRAPH_HOME = path.join(await tmp('hlg-git-srv-home-'), 'home');
      try {
        for (let i = 0; i < 2; i++) {
          const s = await startServer({ root: dir, port: 0, uiDir: null, git: { env }, terminal: { enabled: false } });
          await s.close();
        }
      } finally {
        if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
        else process.env.HALUGRAPH_HOME = savedHome;
      }
      const lines = fs.readFileSync(exclude(dir, env), 'utf8').split('\n');
      expect(lines.filter((l) => l === '/.claude/settings.local.json')).toHaveLength(1);
      expect(lines.filter((l) => l === '/CLAUDE.local.md')).toHaveLength(1);
    });
  });

  describe('excludeLine / gitPathFile (pure; both platforms\' rules)', () => {
    it('excludeLine: anchored at the top level, the prefix as git gives it (forward slashes), glob characters and a backslash escaped', () => {
      expect(excludeLine('', LOCAL)).toBe('/.claude/settings.local.json');
      expect(excludeLine('a b/ü ✨/', NOTES)).toBe('/a b/ü ✨/CLAUDE.local.md');
      expect(excludeLine('x[1]/y*z?/', NOTES)).toBe('/x\\[1]/y\\*z\\?/CLAUDE.local.md');
      expect(excludeLine('a\\b/', NOTES)).toBe('/a\\\\b/CLAUDE.local.md');
      expect(excludeLine('#x/!y/', NOTES)).toBe('/#x/!y/CLAUDE.local.md'); // never at a line start: no comment, no negation
      expect(excludeLine('trailing /', NOTES)).toBe('/trailing /CLAUDE.local.md'); // a space before the slash is no trailing space
      // a line break would split the line (gitignore has no escape for it): no line
      expect(excludeLine('a\nb/', NOTES)).toBeNull();
      expect(excludeLine('a\rb/', NOTES)).toBeNull();
    });

    it('gitPathFile: git\'s answer, relative to the folder or absolute (Windows: C:/… with forward slashes)', () => {
      expect(gitPathFile('/home/a/p', '.git/info/exclude\n', 'linux')).toBe('/home/a/p/.git/info/exclude');
      expect(gitPathFile('/home/a/p q', '../.git/info/exclude', 'darwin')).toBe('/home/a/.git/info/exclude');
      expect(gitPathFile('/home/a/p', '/repo/.git/info/exclude', 'linux')).toBe('/repo/.git/info/exclude');
      expect(gitPathFile('C:\\Users\\a b\\p', '.git/info/exclude', 'win32')).toBe('C:\\Users\\a b\\p\\.git\\info\\exclude');
      expect(gitPathFile('C:\\Users\\a b\\p\\sub', 'C:/Users/a b/p/.git/info/exclude', 'win32')).toBe('C:\\Users\\a b\\p\\.git\\info\\exclude');
      expect(gitPathFile('C:\\p', '\r\n', 'win32')).toBeNull();
    });
  });
});

describe('(auto start, spec §13.17) may halugraph AI start by itself', () => {
  it('yes until this clone says no; only a change is written; a folder without a repository keeps nothing', async () => {
    const { dir, git, env } = await repo('[halugraph]\n\tautoStart = off\n');
    expect(await git.autoStartAllowed()).toBe(true); // the global value is not this clone's
    await git.setAutoStartAllowed(true);
    expect(rawGit(dir, env, 'config', '--local', '--list')).not.toMatch(/autostart/i);
    await git.setAutoStartAllowed(false);
    expect([await git.autoStartAllowed(), rawGit(dir, env, 'config', '--local', '--get', 'halugraph.autoStart').trim()]).toEqual([false, 'off']);
    await git.setAutoStartAllowed(true);
    expect(await git.autoStartAllowed()).toBe(true);
    fs.rmSync(path.join(dir, '.git'), { recursive: true });
    await git.setAutoStartAllowed(false);
    expect(await git.autoStartAllowed()).toBe(true);
  });
});

describe('(tracked prompts, spec §6.7) the choice in the git config, and everCommitted', () => {
  it('on, off, no value, another value; written once even when the key stood twice; only this clone\'s own config counts', async () => {
    const { dir, git, env } = await repo('[halugraph]\n\tconversation = on\n');
    expect(await git.conversationKey()).toBe('halugraph.conversation');
    expect(await git.conversationChoice()).toBeNull(); // the global value is not this clone's
    for (const v of ['on', 'off'] as const) {
      await git.setConversationChoice(v);
      expect(await git.conversationChoice()).toBe(v);
      expect(rawGit(dir, env, 'config', '--local', '--get-all', 'halugraph.conversation').trim()).toBe(v);
    }
    rawGit(dir, env, 'config', '--local', '--add', 'halugraph.conversation', 'maybe');
    expect(await git.conversationChoice()).toBeNull();
    await git.setConversationChoice('off');
    expect(rawGit(dir, env, 'config', '--local', '--get-all', 'halugraph.conversation').trim()).toBe('off');
  });

  it('nested projects: each has its own value; a clone has none', async () => {
    const { dir, git, env } = await repo();
    const [a, b] = ['sub dir ü/a.b', 'sub dir ü/A.b2'].map((p) => path.join(dir, ...p.split('/')));
    for (const p of [a, b]) {
      await fsp.mkdir(p, { recursive: true });
      await fsp.writeFile(path.join(p, 'f'), 'x');
    }
    const [ga, gb] = [new Git(a, { env }), new Git(b, { env })];
    expect(await ga.conversationKey()).toBe('halugraph.sub dir ü/a.b/.conversation');
    await ga.setConversationChoice('on');
    await gb.setConversationChoice('off');
    expect([await ga.conversationChoice(), await gb.conversationChoice(), await git.conversationChoice()]).toEqual(['on', 'off', null]);
    await git.commitAll('all');
    const clone = path.join(await tmp(), 'clone');
    rawGit(dir, env, 'clone', '--quiet', dir, clone);
    expect(await new Git(path.join(clone, 'sub dir ü', 'a.b'), { env }).conversationChoice()).toBeNull();
  });

  it('no repository, a missing folder: no key, setting refuses with 409', async () => {
    const env = await gitEnv();
    const dir = await tmp();
    for (const git of [new Git(dir, { env }), new Git(path.join(dir, 'missing'), { env })]) {
      expect(await git.conversationKey()).toBeNull();
      expect(await git.conversationChoice()).toBeNull();
      await expect(git.setConversationChoice('on')).rejects.toMatchObject({ status: 409 });
      expect(await git.everCommitted(['x'])).toBe(false);
    }
  });

  // (Windows: a folder name cannot hold a line break)
  it.skipIf(WIN)('a nested project whose path holds a line break has no key', async () => {
    const { dir, env } = await repo();
    const p = path.join(dir, 'a\nb');
    await fsp.mkdir(p);
    expect(await new Git(p, { env }).conversationKey()).toBeNull();
    expect(await new Git(p, { env }).everCommitted(['x'])).toBe(false);
  });

  it('ignored: null when git cannot read its config', async () => {
    const { dir, git } = await repo();
    await fsp.writeFile(path.join(dir, '.gitignore'), 'x\n');
    await fsp.writeFile(path.join(dir, '.git', 'config'), '[broken\n');
    expect(await git.ignored(['x'])).toBeNull();
  });

  it('ignored: the ignored ones; none without a repository; null when git cannot say', async () => {
    const { dir, git, env } = await repo();
    await fsp.writeFile(path.join(dir, '.gitignore'), 'x\n');
    expect(await git.ignored(['x', 'y'])).toEqual(new Set(['x']));
    expect(await git.ignored(['y'])).toEqual(new Set());
    expect(await new Git(await tmp(), { env }).ignored(['x'])).toEqual(new Set());
    expect(await new Git(dir, { env, binary: '/nonexistent/git' }).ignored(['x'])).toBeNull();
    await fsp.writeFile(path.join(dir, '.git', 'index'), 'broken');
    expect(await git.ignored(['x'])).toBeNull();
  });

  it('everCommitted: no commits, untracked, staged, committed, deleted since, a glob name, on another branch, dropped by a merge', async () => {
    const { dir, git, env } = await repo();
    const write = (name: string): Promise<void> => fsp.writeFile(path.join(dir, name), name);
    expect(await git.everCommitted(['a'])).toBe(false);
    await write('a');
    await write('decoy');
    rawGit(dir, env, 'add', 'decoy');
    expect(await git.everCommitted(['a', 'decoy'])).toBe(false);
    await git.commitAll('one');
    await write('b');
    expect(await git.everCommitted(['b'])).toBe(false);
    expect(await git.everCommitted(['deco[y]'])).toBe(false); // literal, not a glob
    expect(await git.everCommitted(['b', 'a'])).toBe(true);
    await fsp.rm(path.join(dir, 'a'));
    await git.commitAll('delete a');
    expect(await git.everCommitted(['a'])).toBe(true);
    const id = ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid'];
    rawGit(dir, env, 'checkout', '--quiet', '-b', 'side');
    await write('s');
    await git.commitAll('side');
    await fsp.rm(path.join(dir, 's'));
    await git.commitAll('side again');
    rawGit(dir, env, 'checkout', '--quiet', 'main');
    expect(await git.everCommitted(['s'])).toBe(true);
    await write('m');
    await git.commitAll('main');
    rawGit(dir, env, ...id, 'merge', '--quiet', '-m', 'merge', 'side');
    rawGit(dir, env, 'branch', '--quiet', '-D', 'side');
    expect(await git.everCommitted(['s'])).toBe(true);
    // only what HEAD reaches
    rawGit(dir, env, 'checkout', '--quiet', '-b', 'undone');
    await write('u');
    await git.commitAll('undone');
    expect(await git.committedIn(['u'], 'HEAD')).toBe(true);
    rawGit(dir, env, 'checkout', '--quiet', 'main');
    expect(await git.committedIn(['u'])).toBe(true);
    expect(await git.committedIn(['u'], 'HEAD')).toBe(false);
    expect(await git.committedIn(['s'], 'HEAD')).toBe(true); // deleted in it, and still in its history
    // git that cannot answer: never "never committed"
    await fsp.writeFile(path.join(dir, '.git', 'refs', 'heads', 'broken'), `${'1'.repeat(40)}\n`);
    expect(await git.everCommitted(['zz'])).toBe(true);
  });
});
