import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_COMMIT_MESSAGE, FALLBACK_EMAIL, FALLBACK_NAME, Git, GitError } from './git';

const tmpDirs: string[] = [];
async function tmp(prefix = 'vg-git-'): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => fsp.rm(d, { recursive: true, force: true })));
});

/**
 * Deterministic git environment: an empty (or given) global config, no system config, no identity
 * from the environment, and discovery stopped at the temp dir's parent.
 */
async function gitEnv(globalConfig = ''): Promise<NodeJS.ProcessEnv> {
  const home = await tmp('vg-git-home-');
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
  const dir = await tmp('vg git repo ü-');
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
  it('commits everything with the vibegraph identity when none is configured', async () => {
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
    expect(FALLBACK_NAME).toBe('vibegraph');
    expect(FALLBACK_EMAIL).toBe('vibegraph@localhost');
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
  // silently drops out of git. Linux with core.ignorecase=true shows the same (simulated here).
  it('case-only renames on a case-insensitive setup: the removed spelling is dropped from the index first', async () => {
    const { dir, git, env } = await repo();
    rawGit(dir, env, 'config', 'core.ignorecase', 'true');
    await fsp.mkdir(path.join(dir, 'graphs', 'My Folder ü'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'graphs', 'My Folder ü', 'Foo.yml'), 'old');
    await fsp.writeFile(path.join(dir, 'graphs', '[x]*.yml'), 'glob chars');
    await git.commitAll('add');
    await fsp.rm(path.join(dir, 'graphs', 'My Folder ü', 'Foo.yml'));
    await fsp.writeFile(path.join(dir, 'graphs', 'My Folder ü', 'foo.yml'), 'new');
    const sha = await git.commitAll('rename', { removed: ['graphs/My Folder ü/Foo.yml', 'graphs/never-tracked.yml', 'graphs/*.yml' /* literal, not a glob */] });
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(rawGit(dir, env, '-c', 'core.quotepath=false', 'ls-files').trim().split('\n').sort()).toEqual(['graphs/My Folder ü/foo.yml', 'graphs/[x]*.yml']);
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
    await fsp.writeFile(path.join(dir, '[a]*.txt'), 'g');
    await fsp.writeFile(path.join(dir, 'a.txt'), 'not me'); // would match the glob if it were one
    await fsp.writeFile(path.join(dir, '.gitignore'), 'secret.log\n');
    await fsp.writeFile(path.join(dir, 'secret.log'), 'x');
    const sha = await git.commitPaths('init', ['sub dir ü/new file ✨.md', '[a]*.txt', 'secret.log', '.gitignore', 'sub dir ü/new file ✨.md']);
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    const committed = rawGit(dir, env, '-c', 'core.quotepath=false', 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort();
    expect(committed).toEqual(['.gitignore', '[a]*.txt', 'sub dir ü/new file ✨.md']);
    expect(rawGit(dir, env, 'status', '--porcelain').split('\n').filter(Boolean).sort()).toEqual([' M base.txt', '?? a.txt', 'A  staged.txt']);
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
    const fake = path.join(dir, 'slow-git');
    await fsp.writeFile(fake, '#!/bin/sh\nsleep 5\n');
    await fsp.chmod(fake, 0o755);
    const started = Date.now();
    const err = await new Git(dir, { env, binary: fake, timeoutMs: 200 }).commitAll('x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitError);
    expect((err as GitError).message).toMatch(/timed out/);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('nested project inside a parent repository', () => {
  it('commits and logs only the project folder', async () => {
    const env = await gitEnv();
    const parent = await tmp('vg parent ü-');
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
    expect(await git.commitPaths('vibegraph: initialize project', ['README.md'])).toBeNull();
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
    const parent = await tmp('vg-git-ign-');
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
    const parent = await tmp('vg-git-parent-');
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
