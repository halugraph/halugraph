/**
 * Pure rules of local push / pull (spec §13.8 "Local mode"): accepted and refused remote URLs, credential
 * stripping, the remote choice, `git push --porcelain` / `status --porcelain -z` / `rev-list --count` parsing,
 * failure classification, the environment git runs with — plus the runner (`runGit`): its timeout kills the
 * whole process tree.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeRng } from '../shared/testHelpers';
import {
  checkRemoteUrl,
  chooseRemote,
  classifyGitFailure,
  countStatusEntries,
  escapingLinks,
  isValidRemoteName,
  listTreeSymlinks,
  lastProgressLine,
  mergeRefusal,
  NO_ASKPASS_CONFIG,
  parseAheadBehind,
  parsePushPorcelain,
  redactCredentials,
  remoteGitEnv,
  runGit,
  stripCredentials,
} from './gitRemote';
import { pidAlive } from './terminal/killTree';
import { removeTree } from './testSpawn';

const tmpDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
});
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

describe('checkRemoteUrl — accepted forms', () => {
  it.each([
    ['https://github.com/ada/synth.git', 'https'],
    ['HTTPS://github.com/ada/synth.git', 'https'],
    ['https://user:token@example.com/x.git', 'https'],
    ['https://[::1]:8443/x.git', 'https'],
    ['https://例え.jp/リポ.git', 'https'],
    ['http://intranet.local/x.git', 'http'],
    ['ssh://git@github.com/ada/synth.git', 'ssh'],
    ['ssh://git@github.com:2222/ada/synth.git', 'ssh'],
    ['git@github.com:ada/synth.git', 'scp'],
    ['ada.lovelace@[::1]:repos/x.git', 'scp'],
    ['file:///srv/git/x.git', 'file'],
    ['file:///tmp/a folder with spaces/✨.git', 'file'],
  ] as const)('%s → %s', (url, kind) => {
    const r = checkRemoteUrl(url, 'linux');
    expect(r).toMatchObject({ ok: true, kind });
  });

  it('http gets a warning, https none', () => {
    expect(checkRemoteUrl('http://x.example/r.git', 'linux')).toMatchObject({ ok: true, warning: expect.stringMatching(/unencrypted/) });
    expect(checkRemoteUrl('https://x.example/r.git', 'linux')).not.toHaveProperty('warning');
  });

  it('absolute paths by platform', () => {
    expect(checkRemoteUrl('/srv/git/x.git', 'linux')).toMatchObject({ ok: true, kind: 'path' });
    expect(checkRemoteUrl('/tmp/my folder ✨/x.git', 'darwin')).toMatchObject({ ok: true, kind: 'path' });
    expect(checkRemoteUrl('C:\\Users\\Ada\\My Repos\\x.git', 'win32')).toMatchObject({ ok: true, kind: 'path' });
    expect(checkRemoteUrl('c:/repos/x.git', 'win32')).toMatchObject({ ok: true, kind: 'path' });
    expect(checkRemoteUrl('\\\\server\\share\\x.git', 'win32')).toMatchObject({ ok: true, kind: 'path' });
    // a drive path on POSIX would be read by git as the scp host "C"
    expect(checkRemoteUrl('C:\\repos\\x.git', 'linux')).toMatchObject({ ok: false });
    expect(checkRemoteUrl('c:/repos/x.git', 'linux')).toMatchObject({ ok: false });
  });

  it('surrounding whitespace (a pasted line) is trimmed', () => {
    expect(checkRemoteUrl('  https://github.com/ada/x.git\n', 'linux')).toMatchObject({ ok: true, url: 'https://github.com/ada/x.git' });
  });
});

describe('checkRemoteUrl — refused forms', () => {
  it.each([
    ['', /required/],
    ['   ', /required/],
    ['ext::sh -c touch% /tmp/pwned', /remote helper|transport/i],
    ['fd::17', /remote helper|transport/i],
    ['EXT::sh', /remote helper|transport/i],
    ['testgit::/x', /remote helper|transport/i],
    ['-uhelp', /must not start with "-"/],
    ['--upload-pack=touch /tmp/x', /must not start with "-"/],
    ['-x@host:path', /must not start with "-"/],
    ['https://github.com/a\u0000b', /control/],
    ['https://github.com/a\nb', /control/],
    ['https://github.com/a\u007fb', /control/],
    ['git://github.com/ada/x.git', /https/],
    ['ftp://example.com/x.git', /https/],
    ['relative/path.git', /https/],
    ['../up.git', /https/],
    ['github.com:ada/x.git', /https/],
    ['git@-oProxyCommand=touch:x', /host/],
    ['ssh://-oProxyCommand=touch%20x/y', /host/],
    ['ssh://-oProxyCommand=x@host/y', /user/],
    ['https://', /host/],
    ['ssh://', /host/],
    ['file://', /path/],
    ['git@host:', /path/],
    // (M7, review #43) git url-decodes the authority of a URL before it connects
    ['ssh://%2DoProxyCommand=touch%20x/r', /host/],
    ['ssh://%2doProxyCommand=touch%20x/r', /host/],
    ['ssh://%2Doxx@host/r', /user/],
    ['ssh://git:pw@%2Dhost/r', /host/],
    ['https://%2Dhost/x.git', /host/],
    ['ssh://host%0a-oProxyCommand=x/r', /control/],
    ['ssh://%00@host/r', /control/],
  ] as const)('%j', (url, why) => {
    const r = checkRemoteUrl(url, 'linux');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problem).toMatch(why);
  });

  it('a refused URL is never repeated in the message (it may carry a password)', () => {
    for (const url of ['ada:s3cret@host', 'ftp://ada:s3cret@host/x', 'relative/ada:s3cret']) {
      const r = checkRemoteUrl(url, 'linux');
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.problem, url).not.toContain('s3cret');
    }
  });

  it('non-strings are refused', () => {
    expect(checkRemoteUrl(42 as unknown as string, 'linux').ok).toBe(false);
    expect(checkRemoteUrl(undefined as unknown as string, 'linux').ok).toBe(false);
  });

  it('seeded fuzz: a refused URL never starts with "-" or holds "::" before a slash, and nothing throws', () => {
    const rng = makeRng(0x7e57);
    const alphabet = ['-', ':', '/', '\\', '@', 'a', 'Z', '0', '.', ' ', '%', '\u0000', '\n', '✨', 'ext', 'fd', 'https', 'ssh', 'file', '[', ']'];
    for (let i = 0; i < 3000; i++) {
      let s = '';
      const n = rng.int(12);
      for (let j = 0; j < n; j++) s += rng.pick(alphabet);
      let r: ReturnType<typeof checkRemoteUrl>;
      try {
        r = checkRemoteUrl(s, rng.chance(0.5) ? 'linux' : 'win32');
      } catch (err) {
        throw new Error(`seed 0x7e57, case ${i} ${JSON.stringify(s)} threw: ${(err as Error).message}`);
      }
      if (r.ok) {
        expect(r.url.startsWith('-'), `seed 0x7e57 case ${i}: ${JSON.stringify(s)}`).toBe(false);
        expect(/^[A-Za-z][A-Za-z0-9+.-]*::/.test(r.url), `seed 0x7e57 case ${i}: ${JSON.stringify(s)}`).toBe(false);
        expect(/[\u0000-\u001f\u007f]/.test(r.url), `seed 0x7e57 case ${i}: ${JSON.stringify(s)}`).toBe(false);
      }
    }
  });
});

describe('stripCredentials / redactCredentials', () => {
  it.each([
    ['https://user:secret@github.com/a/b.git', 'https://github.com/a/b.git'],
    ['https://ghp_TOKEN@github.com/a/b.git', 'https://github.com/a/b.git'],
    ['http://a%40b:p%3Ass@host:8080/x', 'http://host:8080/x'],
    ['https://u:p@w@host/x', 'https://host/x'],
    ['ssh://git:pw@host/x.git', 'ssh://git@host/x.git'],
    ['ssh://git@host/x.git', 'ssh://git@host/x.git'],
    ['git@github.com:a/b.git', 'git@github.com:a/b.git'],
    ['/srv/git/x.git', '/srv/git/x.git'],
    ['file:///srv/x.git', 'file:///srv/x.git'],
    ['https://github.com/a/b.git', 'https://github.com/a/b.git'],
    ['https://host/path@with/at', 'https://host/path@with/at'],
    // (M7, review #43) a token in the query string (some hosting services use one) never comes back
    ['https://tok@github.com/x?access_token=SECRET', 'https://github.com/x'],
    ['https://host/repo.git?private_token=SECRET', 'https://host/repo.git'],
    ['http://host/repo.git#SECRET', 'http://host/repo.git'],
    ['HTTPS://host?token=SECRET', 'HTTPS://host'],
  ])('%s → %s', (input, out) => {
    expect(stripCredentials(input)).toBe(out);
  });

  it('(M7, review #43) redacts query strings of http(s) URLs in messages', () => {
    const text = "fatal: unable to access 'https://host/x.git/?access_token=SECRET1': The requested URL returned error: 403\nalso http://u:p@h/y?t=SECRET2#SECRET3 and ssh://git@h/z";
    const red = redactCredentials(text);
    expect(red).not.toMatch(/SECRET|u:p/);
    expect(red).toContain("'https://host/x.git/':");
    expect(red).toContain('http://h/y and');
    expect(red).toContain('ssh://git@h/z');
  });

  it('redacts credentials anywhere in a message', () => {
    const text = "fatal: unable to access 'https://ada:s3cr3t@example.com/x.git/': The requested URL returned error: 403\nalso http://tok@h/y";
    const red = redactCredentials(text);
    expect(red).not.toMatch(/s3cr3t|tok@/);
    expect(red).toContain('https://example.com/x.git/');
    expect(red).toContain('http://h/y');
  });
});

/** Text → its UTF-8 bytes as a byte string (how `listTreeSymlinks` hands paths and targets over). */
const bytes = (text: string): string => Buffer.from(text, 'utf8').toString('latin1');

describe('(M7, D7) escapingLinks: the shared rule (src/shared/treeLinks.ts) with the project folder as prefix', () => {
  const L = (p: string, target: string) => ({ path: bytes(p), target: bytes(target) });
  const paths = (r: { problems: { path: string }[] }) => r.problems.map((p) => Buffer.from(p.path, 'latin1').toString('utf8'));
  it('absolute targets, climbs, chains through the tree\'s links; a nested project only checks its own folder', () => {
    expect(paths(escapingLinks([L('abs', '/etc/passwd'), L('ok/inner', '../graphs/main.yml'), L('a', '.'), L('b', 'a/a/a/../..')], ''))).toEqual(['abs', 'b']);
    expect(paths(escapingLinks([L('outer-link', '/etc'), L('proj ✨/ok', 'a'), L('proj ✨/esc', '../README.md')], bytes('proj ✨/')))).toEqual(['proj ✨/esc']);
  });

  it("(round 4, new problem 1) the verifier's bypass: X → ., x → sub, k → X/X/…/../.credentials.json — refused, whichever sorts first; é as NFC and NFD too", () => {
    const dir = 'agents/compiles/build/latest/';
    const k = L(`${dir}k`, 'X/X/X/X/X/X/../../../../../../.claude/.credentials.json');
    expect(paths(escapingLinks([L(`${dir}X`, '.'), L(`${dir}x`, 'sub'), k], ''))).toEqual([`${dir}X`, `${dir}k`, `${dir}x`]);
    expect(paths(escapingLinks([L(`${dir}x`, '.'), L(`${dir}X`, 'sub'), k], ''))).toEqual([`${dir}X`, `${dir}k`, `${dir}x`]);
    expect(paths(escapingLinks([L('e\u0301', '.'), L('\u00e9', 'sub'), L('k', '\u00e9/\u00e9/../..')], ''))).toContain('k');
  });
});

describe('(M7, D7) listTreeSymlinks: the symlinks of a commit and their targets (git ls-tree + cat-file)', () => {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x' };
  async function linkRepo(prefix: string): Promise<{ repo: string; git: (...args: string[]) => ReturnType<typeof spawnSync>; link: (name: string | Buffer, target: string | Buffer) => void }> {
    const repo = await tmp(prefix);
    const git = (...args: string[]) => spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    git('init', '--quiet');
    fs.writeFileSync(path.join(repo, 'plain.txt'), 'x');
    git('add', 'plain.txt');
    const link = (name: string | Buffer, target: string | Buffer) => {
      const oid = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, env, input: target, encoding: 'utf8' }).stdout.trim();
      // a Buffer name goes through --index-info, as raw bytes (any byte but NUL and newline)
      const r =
        typeof name === 'string'
          ? spawnSync('git', ['update-index', '--add', '--cacheinfo', `120000,${oid},${name}`], { cwd: repo, env })
          : spawnSync('git', ['update-index', '--add', '--index-info'], { cwd: repo, env, input: Buffer.concat([Buffer.from(`120000 ${oid}\t`), name, Buffer.from('\n')]) });
      expect(r.status, String(r.stderr)).toBe(0);
    };
    return { repo, git, link };
  }

  it('reads every link of a commit as bytes (unicode, spaces, a name that is not UTF-8), not regular files', async () => {
    const { repo, git, link } = await linkRepo('hlg tree links ✨ ');
    // (Windows: git refuses newline / tab in a path there — core.protectNTFS; POSIX checks those names too)
    const names = ['k', 'dir ✨/lnk', ...(process.platform === 'win32' ? ['spaced name', 'semi;colon'] : ['nl\nname', 'tab\tname'])];
    const targets = ['../../.claude/.credentials.json', '/etc/passwd', 'Été/ü', 'x'.repeat(3000)];
    names.forEach((n, i) => link(n, targets[i]));
    if (process.platform !== 'win32') link(Buffer.from([0x62, 0x61, 0x64, 0xff]), Buffer.from([0x2e, 0x2e, 0xfe])); // (POSIX: Windows checks out UTF-8 names only)
    expect(git('commit', '--quiet', '-m', 'links').status).toBe(0);
    const sha = String(git('rev-parse', 'HEAD').stdout).trim();
    const r = await listTreeSymlinks(sha, { cwd: repo, env });
    expect('links' in r).toBe(true);
    const want = names.map((n, i) => ({ path: bytes(n), target: bytes(targets[i]) }));
    if (process.platform !== 'win32') want.push({ path: 'bad\xff', target: '..\xfe' });
    if ('links' in r) expect([...r.links].sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual(want.sort((a, b) => (a.path < b.path ? -1 : 1)));
    expect(await listTreeSymlinks('0'.repeat(40), { cwd: repo, env })).toMatchObject({ error: expect.any(String) });
  });

  it('(round 4) a link blob of 8 MB is read without holding it (4096 bytes kept: refused as too long); a tree with more than 20000 links stops the listing and is refused', async () => {
    const { repo, git, link } = await linkRepo('hlg tree links big ');
    link('huge', 'a/'.repeat(4 << 20));
    for (let i = 0; i < 3; i++) link(`fine${i}`, 'plain.txt');
    // 20 005 links, one blob, in one --index-info
    const oid = String(spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, env, input: 'plain.txt', encoding: 'utf8' }).stdout).trim();
    const lines = Array.from({ length: 20_005 }, (_, i) => `120000 ${oid}\tmany/l${i}\n`).join('');
    expect(spawnSync('git', ['update-index', '--add', '--index-info'], { cwd: repo, env, input: lines }).status).toBe(0);
    expect(git('commit', '--quiet', '-m', 'big').status).toBe(0);
    const r = await listTreeSymlinks(String(git('rev-parse', 'HEAD').stdout).trim(), { cwd: repo, env });
    if (!('links' in r)) throw new Error(r.error);
    expect(r).toEqual({ links: [], refused: 'the tree has more than 20000 symbolic links' });
    // the big blob alone
    expect(git('rm', '--quiet', '-r', '--cached', 'many').status).toBe(0);
    expect(git('commit', '--quiet', '-m', 'fewer').status).toBe(0);
    const small = await listTreeSymlinks(String(git('rev-parse', 'HEAD').stdout).trim(), { cwd: repo, env });
    if (!('links' in small)) throw new Error(small.error);
    expect(small.links.find((l) => l.path === 'huge')?.target.length).toBe(4096);
    const check = escapingLinks(small.links, '');
    expect(check.problems.map((p) => [p.path, p.reason])).toEqual([['huge', expect.stringMatching(/longer than 4095 bytes/)]]);
  });
});

describe('chooseRemote / isValidRemoteName', () => {
  it('upstream remote, else origin, else none', () => {
    expect(chooseRemote('upstream', ['origin', 'upstream'])).toBe('upstream');
    expect(chooseRemote(null, ['backup', 'origin'])).toBe('origin');
    expect(chooseRemote(null, ['backup'])).toBe(null);
    expect(chooseRemote(null, [])).toBe(null);
    // a branch tracking a local branch ("." remote) is not a remote
    expect(chooseRemote('.', ['origin'])).toBe('origin');
    // a configured upstream remote that no longer exists
    expect(chooseRemote('gone', ['origin'])).toBe('origin');
  });

  it('remote names', () => {
    for (const ok of ['origin', 'my-fork', 'team/ada', 'ü-remote']) expect(isValidRemoteName(ok), ok).toBe(true);
    for (const bad of ['', '-x', '--force', 'a b', 'a:b', 'a..b', '.hidden', 'x.lock', 'a\u0000', '+x']) expect(isValidRemoteName(bad), bad).toBe(false);
  });
});

describe('parsePushPorcelain', () => {
  it('fast-forward, new branch, up to date, rejected, remote rejected', () => {
    const out = [
      'To /tmp/remote.git',
      ' \tHEAD:refs/heads/main\t1234567..89abcde',
      '*\tHEAD:refs/heads/new\t[new branch]',
      '=\tHEAD:refs/heads/same\t[up to date]',
      '!\tHEAD:refs/heads/behind\t[rejected] (non-fast-forward)',
      '!\tHEAD:refs/heads/hook\t[remote rejected] (pre-receive hook declined)',
      'Done',
      '',
    ].join('\n');
    expect(parsePushPorcelain(out)).toEqual([
      { flag: ' ', from: 'HEAD', to: 'refs/heads/main', summary: '1234567..89abcde', old: '1234567', new: '89abcde' },
      { flag: '*', from: 'HEAD', to: 'refs/heads/new', summary: '[new branch]' },
      { flag: '=', from: 'HEAD', to: 'refs/heads/same', summary: '[up to date]' },
      { flag: '!', from: 'HEAD', to: 'refs/heads/behind', summary: '[rejected]', reason: 'non-fast-forward' },
      { flag: '!', from: 'HEAD', to: 'refs/heads/hook', summary: '[remote rejected]', reason: 'pre-receive hook declined' },
    ]);
  });

  it('CRLF, garbage and empty input', () => {
    expect(parsePushPorcelain('')).toEqual([]);
    expect(parsePushPorcelain('garbage\nTo x\r\n \tHEAD:refs/heads/ü\t0000000..1111111\r\nDone\r\n')).toEqual([
      { flag: ' ', from: 'HEAD', to: 'refs/heads/ü', summary: '0000000..1111111', old: '0000000', new: '1111111' },
    ]);
    expect(parsePushPorcelain('?\tHEAD:x\ty\n')).toEqual([]);
  });
});

describe('parseAheadBehind / countStatusEntries', () => {
  it('rev-list --left-right --count', () => {
    expect(parseAheadBehind('2\t5\n')).toEqual({ ahead: 2, behind: 5 });
    expect(parseAheadBehind('0\t0')).toEqual({ ahead: 0, behind: 0 });
    expect(parseAheadBehind('')).toBeNull();
    expect(parseAheadBehind('x\ty')).toBeNull();
    expect(parseAheadBehind('1 2')).toEqual({ ahead: 1, behind: 2 });
  });

  it('status --porcelain -z: renames and copies carry a second path', () => {
    expect(countStatusEntries('')).toBe(0);
    expect(countStatusEntries(' M graphs/main.yml\0?? assets/x.png\0')).toBe(2);
    expect(countStatusEntries('R  new name.yml\0old name.yml\0 M ✨.yml\0')).toBe(2);
    expect(countStatusEntries('C  copy.yml\0orig.yml\0')).toBe(1);
    expect(countStatusEntries(' R b\0a\0')).toBe(1);
    expect(countStatusEntries('A  a\0')).toBe(1);
  });
});

describe('classifyGitFailure', () => {
  it.each([
    ['fatal: Authentication failed for \'https://github.com/a/b.git/\'', 'auth-failed'],
    ['fatal: could not read Username for \'https://github.com\': terminal prompts disabled', 'auth-failed'],
    ['git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.', 'auth-failed'],
    ['remote: Permission to a/b.git denied to ada.\nfatal: unable to access', 'auth-failed'],
    ['fatal: unable to access \'https://x/\': The requested URL returned error: 403', 'auth-failed'],
    ['Host key verification failed.\nfatal: Could not read from remote repository.', 'auth-failed'],
    ['error: unable to write file: No space left on device', 'full'],
    ['fatal: write error: Disk quota exceeded', 'full'],
    ['ERROR: Repository not found.', 'failed'],
    ["fatal: unable to access 'https://nope.invalid/': Could not resolve host: nope.invalid", 'failed'],
    ['something else', 'failed'],
    ['', 'failed'],
  ] as const)('%j → %s', (stderr, code) => {
    const r = classifyGitFailure(stderr);
    expect(r.code).toBe(code);
    expect(r.hint.length).toBeGreaterThan(10);
  });

  it('auth hints name the credential manager and SSH keys; the remote is named', () => {
    const r = classifyGitFailure('fatal: Authentication failed', 'origin');
    expect(r.hint).toMatch(/credential/i);
    expect(r.hint).toMatch(/SSH/);
    expect(r.hint).toContain('origin');
  });

  // *(M7, auth: password, spec §13.8)* Push from a cloud workspace runs with the user's own credentials there
  const LOCAL_AUTH_HINT =
    'git could not sign in to origin. HTTPS: set up a credential manager (Git Credential Manager, or `gh auth setup-git` for GitHub) or push once from a terminal, which stores your login. SSH: add your SSH key to the ssh-agent and to your account. halugraph never asks for a password itself.';
  const LOCAL_HOST_KEY_HINT = 'ssh does not know the host of origin yet. Connect once from a terminal (e.g. `ssh -T git@github.com`) and accept its key, then push again.';

  it('(auth: password) the local hints stay word for word (default and "local")', () => {
    expect(classifyGitFailure('fatal: Authentication failed', 'origin').hint).toBe(LOCAL_AUTH_HINT);
    expect(classifyGitFailure('fatal: Authentication failed', 'origin', 'local').hint).toBe(LOCAL_AUTH_HINT);
    expect(classifyGitFailure('Host key verification failed.', 'origin').hint).toBe(LOCAL_HOST_KEY_HINT);
    expect(classifyGitFailure('Host key verification failed.', 'origin', 'local').hint).toBe(LOCAL_HOST_KEY_HINT);
  });

  it.each([
    "fatal: Authentication failed for 'https://github.com/a/b.git/'",
    "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
    'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.',
  ])('(auth: password) in a cloud workspace an auth failure says how to set up a sign-in in a terminal tab: %j', (stderr) => {
    const r = classifyGitFailure(stderr, 'origin', 'workspace');
    expect(r.code).toBe('auth-failed');
    expect(r.hint).toContain('terminal tab');
    expect(r.hint).toContain('git config --global credential.helper store');
    expect(r.hint).toContain('git push origin HEAD');
    expect(r.hint).toMatch(/token/);
    expect(r.hint).toContain('ssh-keygen');
    expect(r.hint).toContain('ssh -T git@github.com');
    expect(r.hint).toContain('halugraph never asks for a password itself');
    expect(r.hint).not.toContain('Git Credential Manager'); // nothing to install in a workspace
  });

  it('(auth: password) the workspace hints: an unknown host key, and no remote name to put into the push line', () => {
    const hostKey = classifyGitFailure('Host key verification failed.\nfatal: Could not read from remote repository.', 'origin', 'workspace');
    expect(hostKey.code).toBe('auth-failed');
    expect(hostKey.hint).toContain('terminal tab');
    expect(hostKey.hint).toContain('ssh -T git@github.com');
    expect(classifyGitFailure('fatal: Authentication failed', undefined, 'workspace').hint).toContain('`git push`');
    // a name that is not a plain remote name is never put into a command line
    const odd = classifyGitFailure('fatal: Authentication failed', 'a; rm -rf ~', 'workspace').hint;
    expect(odd).toContain('`git push`');
    expect(odd).not.toContain('git push a;');
    // the other failures read the same in both places
    for (const stderr of ['No space left on device', 'ERROR: Repository not found.', 'something else']) {
      expect(classifyGitFailure(stderr, 'origin', 'workspace')).toEqual(classifyGitFailure(stderr, 'origin'));
    }
  });
});

/**
 * *(round 5)* A merge git refused before writing anything is told by git's own words at the very start of its
 * stderr — never by a file name, which git prints only after its own words (the verifier's fetched file
 * "z would be overwritten by merge.bin" failed mid-checkout and was taken for a refusal: nothing was restored).
 */
describe('(round 5) mergeRefusal: the paths of a merge git refused, from its own words only', () => {
  const ok = (stderr: string, extra: Partial<Parameters<typeof mergeRefusal>[0]> = {}) => mergeRefusal({ code: 1, stdout: 'Updating 3ef1bc5..ad5526e\n', stderr, timedOut: false, killed: false, ...extra });
  // (git 2.43, real output: a fast-forward with both kinds; the ort strategy adds its own last line)
  const FF = 'error: Your local changes to the following files would be overwritten by merge:\n\ta.yaml\n\tdir ✨/c.yaml\nPlease commit your changes or stash them before you merge.\nerror: The following untracked working tree files would be overwritten by merge:\n\tnew.yaml\nPlease move or remove them before you merge.\nAborting\n';
  const ORT = 'error: The following untracked working tree files would be removed by merge:\n\tgone.yaml\nPlease move or remove them before you merge.\nAborting\nMerge with strategy ort failed.\n';

  it("git's refusals: every path it names (both kinds; the ort strategy; CRLF; no advice lines)", () => {
    expect(ok(FF)).toEqual(new Set(['a.yaml', 'dir ✨/c.yaml', 'new.yaml']));
    expect(ok(ORT, { code: 2 })).toEqual(new Set(['gone.yaml']));
    expect(ok(FF.replace(/\n/g, '\r\n'))).toEqual(new Set(['a.yaml', 'dir ✨/c.yaml', 'new.yaml']));
    expect(ok('error: Your local changes to the following files would be overwritten by merge:\n\ta.yaml\nAborting\n')).toEqual(new Set(['a.yaml']));
  });

  it("a write that failed mid-checkout is no refusal, whatever the fetched file's name says (also on a later line, after a newline in a name)", () => {
    for (const stderr of [
      'error: unable to write file z would be overwritten by merge.bin\n',
      'error: unable to write file z would be overwritten by merge.bin\nMerge with strategy ort failed.\n',
      'error: unable to create file x\nerror: Your local changes to the following files would be overwritten by merge:\n\ta.yaml\nAborting\n: File too large\n',
      'error: unable to write file commit your changes or stash them unmerged files.bin\n',
      'fatal: unable to checkout working tree\n',
      ' error: Your local changes to the following files would be overwritten by merge:\n\ta.yaml\n',
      'error: Your local changes to the following files would be overwritten by merge: \n\ta.yaml\n',
      '',
    ]) {
      expect(ok(stderr), JSON.stringify(stderr)).toBeNull();
    }
  });

  it('a killed, timed-out, errored or successful run, or one whose stderr was cut to its end, is never a refusal', () => {
    expect(ok(FF, { code: null, timedOut: true })).toBeNull();
    expect(ok(FF, { code: null, killed: true })).toBeNull();
    expect(ok(FF, { code: null })).toBeNull();
    expect(ok(FF, { error: 'spawn EAGAIN' })).toBeNull();
    expect(ok(FF, { code: 0 })).toBeNull();
    expect(ok(FF, { stderrTruncated: true })).toBeNull();
  });

  it('another language (git translates its words) is no refusal: the content-based restore decides', () => {
    expect(ok('Fehler: Ihre lokalen Änderungen in den folgenden Dateien würden durch den Merge überschrieben werden:\n\ta.yaml\nAbbruch\n')).toBeNull();
  });
});

describe('remoteGitEnv', () => {
  const base = { PATH: '/usr/bin', HOME: '/home/ada', GIT_DIR: '/elsewhere/.git', GIT_WORK_TREE: '/x', GIT_INDEX_FILE: '/y' };

  it('never prompts; BatchMode ssh unless the user chose an ssh command', () => {
    const env = remoteGitEnv(base, { sshCommandConfigured: false });
    expect(env).toMatchObject({ GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes', PATH: '/usr/bin' });
    expect(env.GIT_DIR).toBeUndefined();
    expect(env.GIT_WORK_TREE).toBeUndefined();
    expect(env.GIT_INDEX_FILE).toBeUndefined();
    expect(base.GIT_DIR).toBe('/elsewhere/.git'); // not mutated
  });

  it('core.sshCommand, GIT_SSH_COMMAND or GIT_SSH win', () => {
    expect(remoteGitEnv(base, { sshCommandConfigured: true }).GIT_SSH_COMMAND).toBeUndefined();
    expect(remoteGitEnv({ ...base, GIT_SSH_COMMAND: 'ssh -i k' }, { sshCommandConfigured: false }).GIT_SSH_COMMAND).toBe('ssh -i k');
    expect(remoteGitEnv({ ...base, GIT_SSH: '/usr/bin/plink' }, { sshCommandConfigured: false }).GIT_SSH_COMMAND).toBeUndefined();
  });

  it('(M7, review #38) no askpass program either: GIT_ASKPASS / SSH_ASKPASS emptied, SSH_ASKPASS_REQUIRE=never', () => {
    const env = remoteGitEnv({ ...base, GIT_ASKPASS: '/usr/bin/ksshaskpass', SSH_ASKPASS: '/usr/libexec/openssh/gnome-ssh-askpass', SSH_ASKPASS_REQUIRE: 'force' }, { sshCommandConfigured: false });
    expect(env).toMatchObject({ GIT_ASKPASS: '', SSH_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never' });
    expect(remoteGitEnv(base, { sshCommandConfigured: true })).toMatchObject({ GIT_ASKPASS: '', SSH_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never' });
    const win = remoteGitEnv({ Path: 'C:\\x', Git_AskPass: 'C:\\askpass.exe', ssh_askpass: 'C:\\a.exe' }, { sshCommandConfigured: false, platform: 'win32' });
    expect(Object.entries(win).filter(([k]) => k.toLowerCase() === 'git_askpass')).toEqual([['GIT_ASKPASS', '']]);
    expect(Object.entries(win).filter(([k]) => k.toLowerCase() === 'ssh_askpass')).toEqual([['SSH_ASKPASS', '']]);
    expect(NO_ASKPASS_CONFIG).toEqual(['-c', 'core.askPass=']);
  });

  it('Windows: variable names are case-insensitive', () => {
    const env = remoteGitEnv({ Path: 'C:\\x', Git_Ssh: 'C:\\plink.exe', gcm_interactive: 'always', git_terminal_prompt: '1' }, { sshCommandConfigured: false, platform: 'win32' });
    expect(env.GIT_SSH_COMMAND).toBeUndefined();
    expect(Object.entries(env).filter(([k]) => k.toLowerCase() === 'gcm_interactive')).toEqual([['GCM_INTERACTIVE', 'never']]);
    expect(Object.entries(env).filter(([k]) => k.toLowerCase() === 'git_terminal_prompt')).toEqual([['GIT_TERMINAL_PROMPT', '0']]);
  });
});

describe('lastProgressLine', () => {
  it('the last non-empty \\r / \\n segment, control characters and credentials removed, bounded', () => {
    expect(lastProgressLine('Counting objects: 1\rCounting objects: 100% (3/3), done.\nWriting objects:  50% (1/2)\r')).toBe('Writing objects:  50% (1/2)');
    expect(lastProgressLine('')).toBeNull();
    expect(lastProgressLine('\r\n\r')).toBeNull();
    expect(lastProgressLine('To https://ada:pw@h/x\n')).toBe('To https://h/x');
    expect(lastProgressLine('\u001b[31mred\u001b[0m\n')).toBe('red');
    expect(lastProgressLine('x'.repeat(1000))!.length).toBeLessThanOrEqual(200);
  });
});

describe('runGit', () => {
  it('runs git with arguments verbatim (unicode, spaces) and returns stdout / stderr', async () => {
    const dir = await tmp('hlg rungit ✨ ');
    const r = await runGit(['init', '--quiet', path.join(dir, 'a repo ü')], { cwd: dir, env: process.env });
    expect(r.code).toBe(0);
    expect(fs.existsSync(path.join(dir, 'a repo ü', '.git'))).toBe(true);
    const bad = await runGit(['definitely-not-a-command'], { cwd: dir, env: process.env });
    expect(bad.code).not.toBe(0);
    expect(bad.stderr).toMatch(/not a git command/);
    expect(bad.timedOut).toBe(false);
  });

  it('a missing binary is an error, never a throw', async () => {
    const r = await runGit(['--version'], { cwd: os.tmpdir(), env: process.env, binary: path.join(os.tmpdir(), 'no such git ✨') });
    expect(r.code).toBeNull();
    expect(r.error).toBeTruthy();
  });

  it('progress lines arrive while it runs', async () => {
    const lines: string[] = [];
    const dir = await tmp('hlg-rungit-progress-');
    await runGit(['definitely-not-a-command'], { cwd: dir, env: process.env, onProgress: (l) => lines.push(l) });
    expect(lines.join('\n')).toMatch(/not a git command/);
  });

  // the tree: git → the ssh command (a node script) → a sleeping grandchild; all must die at the timeout
  it('a timeout kills the whole process tree (git, the ssh command and its child)', async () => {
    const dir = await tmp('hlg rungit hang ✨ ');
    const pidFile = path.join(dir, 'pids.txt');
    const script = path.join(dir, 'fake ssh.mjs');
    await fsp.writeFile(
      script,
      `import { spawn } from 'node:child_process';
import fs from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, process.pid + ' ' + child.pid);
setInterval(() => {}, 1000);
`,
    );
    const repo = path.join(dir, 'repo');
    expect(spawnSync('git', ['init', '--quiet', repo]).status).toBe(0);
    const sshCommand = `'${process.execPath.replace(/\\/g, '/')}' '${script.replace(/\\/g, '/')}'`;
    const started = Date.now();
    const r = await runGit(['ls-remote', 'ssh://example.invalid/x.git'], { cwd: repo, env: { ...process.env, GIT_SSH_COMMAND: sshCommand }, timeoutMs: 2500 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(15_000);
    const pids = (await fsp.readFile(pidFile, 'utf8')).trim().split(' ').map(Number);
    expect(pids).toHaveLength(2);
    const deadline = Date.now() + 5000;
    while (pids.some(pidAlive) && Date.now() < deadline) await new Promise((res) => setTimeout(res, 50));
    expect(pids.filter(pidAlive)).toEqual([]);
  }, 30_000);

  it('(round 5) a stderr longer than 256 KiB keeps its end and says it was cut (stderrTruncated); a short one is whole', async () => {
    const dir = await tmp('hlg rungit spew ✨ ');
    const script = path.join(dir, 'spew ssh.mjs');
    await fsp.writeFile(script, "process.stderr.write('B'.repeat(300 * 1024) + 'END\\n', () => process.exit(1));\n");
    const repo = path.join(dir, 'repo');
    expect(spawnSync('git', ['init', '--quiet', repo]).status).toBe(0);
    const r = await runGit(['ls-remote', 'ssh://example.invalid/x.git'], { cwd: repo, env: { ...process.env, GIT_SSH_COMMAND: `'${process.execPath.replace(/\\/g, '/')}' '${script.replace(/\\/g, '/')}'` }, timeoutMs: 60_000 });
    expect(r.code).not.toBe(0);
    expect(r.stderrTruncated).toBe(true);
    expect(r.stderr.length).toBeLessThanOrEqual(256 * 1024);
    expect(r.stderr).toMatch(/END\n[^]*$/);
    expect(r.stderr.startsWith('B')).toBe(true); // (the beginning was dropped)
    const short = await runGit(['definitely-not-a-command'], { cwd: dir, env: process.env });
    expect(short.stderrTruncated).toBeFalsy();
  }, 30_000);

  it('kill() ends a running git at once (shutdown)', async () => {
    const dir = await tmp('hlg-rungit-kill-');
    const script = path.join(dir, 'hang.mjs');
    await fsp.writeFile(script, 'setInterval(() => {}, 1000);\n');
    const repo = path.join(dir, 'repo');
    expect(spawnSync('git', ['init', '--quiet', repo]).status).toBe(0);
    const run = runGit(['ls-remote', 'ssh://example.invalid/x.git'], {
      cwd: repo,
      env: { ...process.env, GIT_SSH_COMMAND: `'${process.execPath.replace(/\\/g, '/')}' '${script.replace(/\\/g, '/')}'` },
      timeoutMs: 60_000,
    });
    await new Promise((res) => setTimeout(res, 500));
    run.kill();
    const r = await run;
    expect(r.killed).toBe(true);
  }, 30_000);
});
