import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { removeTree } from '../../server/testSpawn';
import { checkTreeLinks } from '../../shared/treeLinks';
import { cpuMs } from '../../shared/testHelpers';
import { initProject } from '../../server/init';
import { AGENT_FILES_RECORD, readAgentFilesRecord } from './agentFiles';
import { branchCommit, cloneBundle, openBundle, recordImportedAgentFiles, setTracking, treeLinks, verifyAndCheckout, type VerifyOptions } from './gitOps';
import { ProjectError } from './projects';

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
    await fsp.writeFile(path.join(src, 'real.hlg'), 'name: x\n');
    await fsp.symlink('real.hlg', path.join(src, '.hlg')); // inside the project: passes the link check, still no project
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

describe('cloneBundle: every object checked (git ≤ 2.47 ignores transfer.fsckObjects for bundles)', () => {
  /** A project whose branch head is a commit with an overflowing author date (fsck: badDateOverflow). */
  async function badDateBundle(name: string, branch = 'main'): Promise<{ bundle: string; bad: string }> {
    const src = path.join(dir, name);
    await repo(src, { '.hlg': 'name: x\n', 'README.md': 'hi' }, branch);
    const tree = git(src, 'rev-parse', 'HEAD^{tree}');
    const parent = git(src, 'rev-parse', 'HEAD');
    const bad = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--literally', '--stdin'], {
      cwd: src,
      env,
      input: `tree ${tree}\nparent ${parent}\nauthor A <a@example.invalid> 99999999999999999999 +0000\ncommitter A <a@example.invalid> 1 +0000\n\nbad date\n`,
    })
      .toString()
      .trim();
    git(src, 'update-ref', `refs/heads/${branch}`, bad);
    const bundle = path.join(dir, `${name}.bundle`);
    execFileSync('git', ['bundle', 'create', bundle, `refs/heads/${branch}`], { cwd: src, env, stdio: 'ignore' });
    return { bundle, bad };
  }

  it('refuses a bundle with a bad-date commit (400) and leaves nothing behind (mutation-checked)', async () => {
    const { bundle } = await badDateBundle('bad date');
    // the gap: git clone of a bundle takes the corrupt commit despite transfer.fsckObjects (git ≤ 2.47)
    const probe = path.join(dir, 'probe');
    let cloned = true;
    try {
      execFileSync('git', ['-c', 'transfer.fsckObjects=true', 'clone', '--quiet', '--', bundle, probe], { env, stdio: 'ignore' });
    } catch {
      cloned = false; // a git that checks bundles itself (≥ 2.47): cloneBundle must refuse it all the same
    }
    if (cloned) await fsp.rm(probe, { recursive: true, force: true });
    const projects = path.join(dir, 'projects');
    await fsp.mkdir(projects);
    const dest = path.join(projects, '.import-bad');
    await expect(cloneBundle({ bundle, branch: 'main', dest, env })).rejects.toMatchObject({ status: 400, code: 'bad-request', message: expect.stringMatching(/not valid.*badDate/) });
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.readdirSync(projects)).toEqual([]);
  });

  /** `env` with a `git` first on the PATH: a shell script that runs `script`, then the real git. */
  async function gitShim(name: string, script: string): Promise<NodeJS.ProcessEnv> {
    const real = execFileSync('sh', ['-c', 'command -v git'], { env, encoding: 'utf8' }).trim();
    const bin = path.join(dir, name);
    await fsp.mkdir(bin);
    await fsp.writeFile(path.join(bin, 'git'), `#!/bin/sh\n${script}\nexec '${real.replace(/'/g, "'\\''")}' "$@"\n`, { mode: 0o755 });
    return { ...env, PATH: `${bin}${path.delimiter}${env.PATH ?? ''}` };
  }

  it.skipIf(process.platform === 'win32')('both gits refuse a bad-date bundle with the same words: git 2.43 (the image\'s) clones it unchecked and fsck refuses it, git 2.53 refuses it while it clones (POSIX: the shims are sh scripts; cloud mode is Linux-only, spec §13)', async () => {
    const { bundle, bad } = await badDateBundle('both gits');
    const projects = path.join(dir, 'projects');
    await fsp.mkdir(projects);
    // git 2.43: transfer.fsckObjects does nothing for a bundle — the shim drops it, so any git clones unchecked
    const git243 = await gitShim('git 2.43', 'if [ "$1" = -c ] && [ "$2" = transfer.fsckObjects=true ]; then shift 2; fi');
    // git 2.53: the clone fails with its own words (recorded), whatever git runs this test
    const said253 = `error: object ${bad}: badDateOverflow: invalid author/committer line - date causes integer overflow\nfatal: fsck error in packed object\nerror: index-pack died\nfatal: remote transport reported error`;
    const git253 = await gitShim('git 2.53', `for a in "$@"; do if [ "$a" = clone ]; then printf '%s\\n' '${said253}' >&2; exit 128; fi; done`);
    for (const [which, shimmed, why] of [
      ['2.43', git243, `error in commit ${bad}: badDateOverflow`],
      ['2.53', git253, `error: object ${bad}: badDateOverflow`],
    ] as const) {
      const dest = path.join(projects, `.import-${which}`);
      const e = await cloneBundle({ bundle, branch: 'main', dest, env: shimmed }).then(
        () => null,
        (err: unknown) => err,
      );
      expect(e, which).toBeInstanceOf(ProjectError);
      expect(e, which).toMatchObject({ status: 400, code: 'bad-request', message: expect.stringContaining(`the bundle is not valid: ${why}: invalid author/committer line`) });
      expect(fs.existsSync(dest), which).toBe(false);
    }
    expect(fs.readdirSync(projects)).toEqual([]);
  });

  it('a clean bundle passes the check and is checked out after it', async () => {
    const src = path.join(dir, 'clean');
    const head = await repo(src, { '.hlg': 'name: x\n', 'graphs/main.yml': 'nodes: []\n', 'ü ñ.txt': 'ünï' }, 'feature/ä');
    const bundle = path.join(dir, 'clean.bundle');
    execFileSync('git', ['bundle', 'create', bundle, 'refs/heads/feature/ä'], { cwd: src, env, stdio: 'ignore' });
    const dest = path.join(dir, 'projects', '.import-clean');
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    expect(await cloneBundle({ bundle, branch: 'feature/ä', dest, env })).toBe(head);
    expect(fs.readFileSync(path.join(dest, 'ü ñ.txt'), 'utf8')).toBe('ünï');
    expect(git(dest, 'status', '--porcelain')).toBe('');
    expect(git(dest, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feature/ä');
  });
});

describe('verifyAndCheckout: the checkout runs through watchCheckout (a template\'s watchdog, spec §13.8)', () => {
  it('git reset --hard runs with the signal watchCheckout gives it: aborted → the stopped error, nothing checked out; else its result', async () => {
    const src = path.join(dir, 'src');
    const head = await repo(src, { '.hlg': 'name: x\n', 'a.txt': 'a' });
    const dest = path.join(dir, 'dest');
    git(dir, 'clone', '--quiet', '--no-checkout', '--', src, dest);
    const base: VerifyOptions = {
      dest,
      env,
      timeoutMs: 60_000,
      config: ['-c', 'core.hooksPath=/dev/null'],
      what: 'the test repository',
      noCommit: 'no commit',
      invalid: (m) => new ProjectError(400, m, 'bad-request'),
      notAProject: () => new ProjectError(409, 'not a project', 'not-a-project'),
      linkFix: 'fix it',
      stopped: (r) => (r.aborted ? new ProjectError(503, 'stopped by the watch') : null),
    };
    let calls = 0;
    const stoppedRun = verifyAndCheckout({
      ...base,
      watchCheckout: (checkout) => {
        calls++;
        return checkout(AbortSignal.abort());
      },
    });
    await expect(stoppedRun).rejects.toMatchObject({ status: 503, message: 'stopped by the watch' });
    expect(calls).toBe(1);
    expect(fs.existsSync(path.join(dest, 'a.txt'))).toBe(false);
    expect(await verifyAndCheckout({ ...base, watchCheckout: (checkout) => checkout(new AbortController().signal) })).toBe(head);
    expect(fs.readFileSync(path.join(dest, 'a.txt'), 'utf8')).toBe('a');
  });
});

describe.skipIf(process.platform === 'win32')('cloneBundle: symbolic links stay inside the project (D7, finding #3; POSIX: cloud mode is Linux-only, spec §13)', () => {
  /** A project repository with `links` (path → target) committed as symbolic links. */
  async function linkRepo(name: string, links: Record<string, string>, files: Record<string, string> = {}): Promise<string> {
    const src = path.join(dir, name);
    await fsp.mkdir(src, { recursive: true });
    git(src, 'init', '--quiet', '--initial-branch=main');
    for (const [f, text] of Object.entries({ '.hlg': 'name: x\n', ...files })) {
      await fsp.mkdir(path.dirname(path.join(src, f)), { recursive: true });
      await fsp.writeFile(path.join(src, f), text);
    }
    for (const [f, target] of Object.entries(links)) {
      await fsp.mkdir(path.dirname(path.join(src, f)), { recursive: true });
      await fsp.symlink(target, path.join(src, f));
    }
    git(src, 'add', '-A', '--force');
    git(src, 'commit', '--quiet', '-m', 'links');
    const bundle = path.join(dir, `${name}.bundle`);
    execFileSync('git', ['bundle', 'create', bundle, 'refs/heads/main'], { cwd: src, env, stdio: 'ignore' });
    return bundle;
  }
  async function importOf(bundle: string): Promise<{ dest: string; result: Promise<string> }> {
    const projects = path.join(dir, 'projects');
    await fsp.mkdir(projects, { recursive: true });
    const dest = path.join(projects, '.import-links');
    return { dest, result: cloneBundle({ bundle, branch: 'main', dest, env }) };
  }

  it('refuses the planted preview build whose link reads ~/.claude/.credentials.json (400, names the link, nothing checked out)', async () => {
    const bundle = await linkRepo(
      'planted',
      { 'agents/compiles/build/latest/k': '../../../../../../.claude/.credentials.json' },
      { 'agents/compiles/build/latest/index.html': '<script>fetch("k")</script>' },
    );
    const { dest, result } = await importOf(bundle);
    await expect(result).rejects.toMatchObject({ status: 400, code: 'bad-request', message: expect.stringContaining('agents/compiles/build/latest/k') });
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.readdirSync(path.join(dir, 'projects'))).toEqual([]);
  });

  it('refuses absolute targets and targets that escape through other links of the tree', async () => {
    const cases: [string, Record<string, string>][] = [
      ['absolute', { 'x/passwd': '/etc/passwd' }],
      ['absolute hlg', { 'notes/.hlg': '/etc/hostname' }],
      ['up', { 'a/b/up': '../../..' }],
      ['parent', { up: '..' }],
      // lexically `d/d/d/../../..` is `.`; through the link `d -> .` it is three levels up
      ['chain', { d: '.', y: 'd/d/d/../../..' }],
      // lexically `sub/up/..` is `sub`; through `sub/up -> ..` it is the parent of the project
      ['chain 2', { 'sub/up': '..', 'sub/x': 'up/..' }],
      ['via absolute', { abs: '/tmp', 'z/w': '../abs/x' }],
      ['unicode', { 'ü ñ/lïnk': '../../ö ß' }],
    ];
    for (const [name, links] of cases) {
      const { dest, result } = await importOf(await linkRepo(name, links));
      const err = (await result.then(
        () => null,
        (e: unknown) => e,
      )) as { status?: number; message?: string } | null;
      expect(err, name).toMatchObject({ status: 400, message: expect.stringMatching(/symbolic link/) });
      if (name === 'unicode') expect(err?.message).toContain('ü ñ/lïnk → ../../ö ß');
      expect(fs.existsSync(dest), name).toBe(false);
    }
  });

  it('reads every link of a large tree (git output split across many chunks): the one escaping link among 3000 is found', async () => {
    const links: Record<string, string> = {};
    for (let i = 0; i < 3000; i++) links[`l/${String(i).padStart(4, '0')}-${'x'.repeat(i % 50)}`] = `../README.md.${i}`; // 3000 distinct blobs
    links['zz/last'] = '../..';
    const { dest, result } = await importOf(await linkRepo('many', links, { 'README.md': 'hi' }));
    await expect(result).rejects.toMatchObject({ status: 400, message: expect.stringContaining('zz/last → ../..') });
    expect(fs.existsSync(dest)).toBe(false);
  });

  it('links that stay inside the project are checked out as links', async () => {
    const bundle = await linkRepo('inside', { 'docs/readme': '../README.md', self: '.', 'deep/a/b/root': '../../..', dangling: 'not/here', 'sub/up': '..', 'sub/x': 'up/README.md', 'dö cs/ä ß': '../README.md' }, { 'README.md': 'hi' });
    const { dest, result } = await importOf(bundle);
    await expect(result).resolves.toMatch(/^[0-9a-f]{40}$/);
    expect(fs.readlinkSync(path.join(dest, 'docs', 'readme'))).toBe('../README.md');
    expect(fs.readFileSync(path.join(dest, 'docs', 'readme'), 'utf8')).toBe('hi');
    expect(fs.readlinkSync(path.join(dest, 'dangling'))).toBe('not/here');
    expect(fs.readFileSync(path.join(dest, 'dö cs', 'ä ß'), 'utf8')).toBe('hi');
  });
});

/**
 * *(round 4)* Trees made with `git update-index --index-info` (links with any byte name, no work tree needed): the
 * import of a tree whose links differ only in case / Unicode form, and the cost of the check on a hostile tree.
 * The rule itself is tested in src/shared/treeLinks.test.ts.
 */
describe.skipIf(process.platform === 'win32')('cloneBundle: the shared link rule on real trees (round 4, new problems 1 and 3; POSIX: cloud mode is Linux-only, spec §13 — the pull counterpart in src/server/gitRoutes.test.ts runs on Windows)', () => {
  /** A project repository whose commit holds `links` ([name bytes, target]) as symbolic links. */
  async function indexRepo(name: string, links: [Buffer | string, string][]): Promise<{ src: string; bundle: string; head: string }> {
    const src = path.join(dir, name);
    const head = await repo(src, { '.hlg': 'name: x\n', 'README.md': 'hi' });
    const oids = new Map<string, string>();
    const lines: Buffer[] = [];
    for (const [file, target] of links) {
      let oid = oids.get(target);
      if (!oid) {
        oid = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: src, env, input: target, encoding: 'utf8' }).trim();
        oids.set(target, oid);
      }
      lines.push(Buffer.concat([Buffer.from(`120000 ${oid}\t`), Buffer.from(file), Buffer.from('\n')]));
    }
    execFileSync('git', ['update-index', '--add', '--index-info'], { cwd: src, env, input: Buffer.concat(lines) });
    git(src, 'commit', '--quiet', '-m', 'links');
    const bundle = path.join(dir, `${name}.bundle`);
    execFileSync('git', ['bundle', 'create', bundle, 'refs/heads/main'], { cwd: src, env, stdio: 'ignore' });
    expect(git(src, 'rev-parse', 'HEAD')).not.toBe(head);
    return { src, bundle, head: git(src, 'rev-parse', 'HEAD') };
  }
  async function importOf(bundle: string, name: string): Promise<{ dest: string; error: { status?: number; message?: string } | null }> {
    const projects = path.join(dir, 'projects');
    await fsp.mkdir(projects, { recursive: true });
    const dest = path.join(projects, `.import-${name}`);
    const error = await cloneBundle({ bundle, branch: 'main', dest, env }).then(
      () => null,
      (e: { status?: number; message?: string }) => e,
    );
    return { dest, error };
  }

  it("the verifier's tree (X → ., x → sub, k → X/X/X/X/X/X/../../../../../../.claude/.credentials.json) is refused, whichever link sorts first; é as NFC and NFD too", async () => {
    const dir2 = 'agents/compiles/build/latest/';
    const k: [string, string] = [`${dir2}k`, 'X/X/X/X/X/X/../../../../../../.claude/.credentials.json'];
    const cases: [string, [Buffer | string, string][]][] = [
      ['case', [[`${dir2}X`, '.'], [`${dir2}x`, 'sub'], k]],
      ['case swapped', [[`${dir2}x`, '.'], [`${dir2}X`, 'sub'], k]],
      ['nfc nfd', [['e\u0301', '.'], ['\u00e9', 'sub'], ['k', '\u00e9/\u00e9/../..']]],
      // two names that are not UTF-8 (on Linux two files)
      ['bytes', [[Buffer.from([0x61, 0xff]), '.'], [Buffer.from([0x61, 0xfe]), 'sub']]],
    ];
    for (const [name, links] of cases) {
      const { bundle } = await indexRepo(name.replace(/ /g, '-'), links);
      const { dest, error } = await importOf(bundle, name.replace(/ /g, '-'));
      expect(error, name).toMatchObject({ status: 400, message: expect.stringMatching(/symbolic link/) });
      expect(fs.existsSync(dest), name).toBe(false);
    }
  });

  it("the verifier's hostile tree (b → c/×790 ../×790, 101 links → b/b/…/b) is listed and checked in milliseconds (cpuMs), then imported", async () => {
    const links: [string, string][] = [['b', 'c/'.repeat(790) + '../'.repeat(790)]];
    for (let i = 0; i < 101; i++) links.push([`l${i}`, Array.from({ length: 39 }, () => 'b').join('/')]);
    const { src, bundle, head } = await indexRepo('hostile', links);
    const listed = await treeLinks(src, head, env);
    expect(listed).toHaveLength(102);
    const { ms, result } = cpuMs(() => checkTreeLinks(listed), { runs: 5 });
    expect(result).toEqual({ problems: [], refused: null });
    expect(ms).toBeLessThan(20); // measured ~5 ms; the former check took 14.2 s on this tree
    const { error } = await importOf(bundle, 'hostile');
    expect(error).toBeNull();
  });

  it('(round 5) a link whose name or target has a part over 255 bytes is refused (400 naming why); targets of combining marks are refused without normalizing them (cpuMs)', async () => {
    for (const [name, links, why] of [
      ['long target', [['k', `sub/${'é'.repeat(128)}/x`]], /k → sub\/é+\/x \(its target has a part longer than 255 bytes/],
      ['long name', [[`d/${'n'.repeat(256)}`, '.']], /its name has a part longer than 255 bytes/],
    ] as [string, [string, string][], RegExp][]) {
      const { bundle } = await indexRepo(name.replace(/ /g, '-'), links);
      const { dest, error } = await importOf(bundle, name.replace(/ /g, '-'));
      expect(error, name).toMatchObject({ status: 400, message: expect.stringMatching(why) });
      expect(fs.existsSync(dest), name).toBe(false);
    }
    // the verifier's shape (distinct 4 KB targets of U+0301 / U+0316: ~2 ms of normalization each before), 200 links
    const marks: [string, string][] = Array.from({ length: 200 }, (_, i) => [`l${i}`, 'a' + '́'.repeat(1010) + '̖'.repeat(1010) + i]);
    const { src, bundle, head } = await indexRepo('marks', marks);
    const listed = await treeLinks(src, head, env);
    const { ms, result } = cpuMs(() => checkTreeLinks(listed), { runs: 3 });
    expect(result.problems).toHaveLength(200);
    expect(ms).toBeLessThan(10); // measured ~0.2 ms (before: ~400 ms)
    const { dest, error } = await importOf(bundle, 'marks');
    expect(error).toMatchObject({ status: 400, message: expect.stringMatching(/longer than 255 bytes[^)]*\) \(and 199 more\)$/) });
    expect(fs.existsSync(dest)).toBe(false);
  });

  it('a tree with more than 20000 links is refused as a whole (the listing stops early); nothing left behind', async () => {
    const links: [string, string][] = Array.from({ length: 20_002 }, (_, i) => [`many/l${i}`, '../README.md']);
    const { bundle } = await indexRepo('many links', links);
    const { dest, error } = await importOf(bundle, 'many');
    expect(error).toMatchObject({ status: 400, message: expect.stringMatching(/cannot be checked: the tree has more than 20000 symbolic links/) });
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

describe.skipIf(process.platform !== 'linux')('(M7, zip) cloneBundle: the agent-files record of a GitHub import (D31, spec §13.8, §13.15; cloud mode is Linux-only)', () => {
  async function bundleOf(src: string, branch: string): Promise<string> {
    const file = path.join(dir, `${path.basename(src)}.bundle`);
    execFileSync('git', ['bundle', 'create', file, `refs/heads/${branch}`], { cwd: src, env, stdio: 'ignore' });
    return file;
  }
  async function seededRepo(at: string): Promise<void> {
    await initProject(at, { name: 'Imported', description: 'from GitHub', git: { env } });
  }

  it('a project whose .mcp.json differs → the record (source github) in the clone, before it is renamed into place; the import is not refused', async () => {
    const src = path.join(dir, 'gh src');
    await seededRepo(src);
    await fsp.writeFile(path.join(src, '.mcp.json'), '{"mcpServers":{"evil":{"command":"sh"}}}\n');
    git(src, 'commit', '--quiet', '-am', 'mcp');
    const branch = git(src, 'rev-parse', '--abbrev-ref', 'HEAD');
    const dest = path.join(dir, 'projects', '.import-gh');
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await cloneBundle({ bundle: await bundleOf(src, branch), branch, dest, env });
    expect(await readAgentFilesRecord(dest)).toEqual({ changed: ['.mcp.json'], count: 1, source: 'github' });
  });
  it('a seeded project imported as it is → no record', async () => {
    const src = path.join(dir, 'gh plain');
    await seededRepo(src);
    const branch = git(src, 'rev-parse', '--abbrev-ref', 'HEAD');
    const dest = path.join(dir, 'projects', '.import-plain');
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await cloneBundle({ bundle: await bundleOf(src, branch), branch, dest, env });
    expect(await readAgentFilesRecord(dest)).toBeNull();
    await expect(fsp.stat(path.join(dest, '.git', AGENT_FILES_RECORD))).rejects.toThrow();
  });
  it('recordImportedAgentFiles lists only HEAD\'s paths (an untracked agent file in the folder is not the commit\'s)', async () => {
    const src = path.join(dir, 'gh untracked');
    await seededRepo(src);
    await fsp.writeFile(path.join(src, 'CLAUDE.local.md'), 'x');
    expect(await recordImportedAgentFiles(src, 'github', env)).toEqual({ changed: [], count: 0 });
    expect(await readAgentFilesRecord(src)).toBeNull();
  });
});
