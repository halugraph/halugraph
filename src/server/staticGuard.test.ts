/**
 * staticGuard.ts: a static file is served under its ONE real name (M4, spec §10 security). The segment
 * rules are pure (both platforms tested everywhere); the on-disk check runs against real files — on
 * Windows with real 8.3 short names and streams, elsewhere it must change nothing.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cpuMs } from '../shared/testHelpers';
import { MAX_REQUEST_PATH, MAX_REQUEST_SEGMENTS, aliasSegmentProblem, isCanonicalRequest, isLinkFreeFolder, requestSegments } from './staticGuard';
import { shortNameOf } from './testWindows';

const WIN = process.platform === 'win32';

describe('aliasSegmentProblem (pure)', () => {
  it('Windows: streams / drive letters (:), trailing dots and spaces, device names are aliases', () => {
    const bad = ['index.html::$DATA', 'data.json:secret', 'C:', 'C:secret.txt', 'index.html.', 'index.html ', 'a. ', 'CON', 'nul', 'nul.html', 'Com1.txt', 'LPT9', 'aux.tar.gz', 'con ', 'CONIN$', 'conout$'];
    for (const seg of bad) expect(aliasSegmentProblem(seg, 'win32'), seg).not.toBeNull();
    const good = ['index.html', 'assets', 'app-1a2b.js', 'console.js', 'nullable.txt', 'com10.txt', 'data~1.json', 'ü ✨.png', '.well-known'];
    for (const seg of good) expect(aliasSegmentProblem(seg, 'win32'), seg).toBeNull();
  });

  it('POSIX: every name is its own name (":" and trailing dots are ordinary characters there)', () => {
    for (const seg of ['index.html::$DATA', 'a:b', 'index.html.', 'CON', 'nul.html']) expect(aliasSegmentProblem(seg, 'linux'), seg).toBeNull();
  });
});

describe('isCanonicalRequest (real files)', () => {
  let root = '';
  beforeAll(async () => {
    root = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg static guard ü-')));
    await fsp.writeFile(path.join(root, '.gitignore'), 'SECRET-gitignore');
    await fsp.mkdir(path.join(root, '.git'));
    await fsp.writeFile(path.join(root, '.git', 'config'), 'SECRET-config');
    await fsp.writeFile(path.join(root, 'index.html'), 'page');
    await fsp.writeFile(path.join(root, 'a rather long name.html'), 'long');
    await fsp.mkdir(path.join(root, 'nested ✨', 'deep'), { recursive: true });
    await fsp.writeFile(path.join(root, 'nested ✨', 'deep', 'x.js'), 'x');
  });
  afterAll(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });

  it('real names pass — root, files, folders, unicode, URL-encoded; missing files pass (the static server 404s them)', async () => {
    for (const p of ['/', '', '/index.html', '/a%20rather%20long%20name.html', '/nested%20%E2%9C%A8/deep/x.js', '/nested%20%E2%9C%A8/deep/', '/missing.js', '/missing/deeper.js']) {
      expect(await isCanonicalRequest(root, p), p).toBe(true);
    }
  });

  it('traversal, NUL bytes and malformed escapes never pass', async () => {
    for (const p of ['/../x', '/a/../../x', '/..%2fx', '/%2e%2e/x', '/..%5cx', '/%00', '/%E0%A4%A']) expect(await isCanonicalRequest(root, p), p).toBe(false);
  });

  it('Windows: case differences are the same name (Windows ignores case) — POSIX: a different (missing) file', async () => {
    expect(await isCanonicalRequest(root, '/INDEX.HTML')).toBe(true);
  });

  it('Windows aliases are refused: segment rules on every platform the server runs on', async () => {
    for (const p of ['/index.html::$DATA', '/index.html%3A%3A$DATA', '/index.html.', '/index.html%20', '/NUL', '/con.txt']) {
      expect(await isCanonicalRequest(root, p, 'win32'), p).toBe(false);
    }
  });

  it.runIf(WIN)('(Windows) 8.3 short names of dot files, dot folders and long names are refused; a named stream too', async () => {
    await fsp.writeFile(path.join(root, 'index.html:hidden'), 'SECRET-stream');
    expect(fs.readFileSync(path.join(root, 'index.html:hidden'), 'utf8')).toBe('SECRET-stream');
    expect(await isCanonicalRequest(root, '/index.html:hidden')).toBe(false);
    const aliases = [shortNameOf(path.join(root, '.gitignore')), shortNameOf(path.join(root, '.git')), shortNameOf(path.join(root, 'a rather long name.html'))];
    if (aliases.includes(null)) {
      console.warn(`staticGuard.test: ${root} has no 8.3 names — only the stream / segment rules were exercised`);
      return;
    }
    const [gitignore, git, long] = aliases as string[];
    for (const p of [`/${gitignore}`, `/${gitignore.toLowerCase()}`, `/${git}/config`, `/${git}/`, `/${long}`]) {
      expect(fs.existsSync(path.join(root, decodeURIComponent(p))), `${p} is a real alias on disk`).toBe(true);
      expect(await isCanonicalRequest(root, p), p).toBe(false);
    }
  });

  it.runIf(WIN)('(Windows) a junction inside the served folder is not followed (its real path is elsewhere)', async () => {
    const outside = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg guard outside-')));
    try {
      await fsp.writeFile(path.join(outside, 'secret.txt'), 'SECRET-outside');
      await fsp.symlink(outside, path.join(root, 'link'), 'junction');
      expect(fs.readFileSync(path.join(root, 'link', 'secret.txt'), 'utf8')).toBe('SECRET-outside');
      expect(await isCanonicalRequest(root, '/link/secret.txt')).toBe(false);
    } finally {
      await fsp.rm(path.join(root, 'link'), { force: true, recursive: false }).catch(() => fsp.rmdir(path.join(root, 'link')));
      await fsp.rm(outside, { recursive: true, force: true });
    }
  });

  it.skipIf(WIN)('(POSIX only: Windows has no case-sensitive names — its counterpart is the case test above) a different case is simply another (missing) name', async () => {
    expect(await isCanonicalRequest(root, '/INDEX.HTML', 'linux')).toBe(true); // not an alias: express.static 404s it
    expect(fs.existsSync(path.join(root, 'INDEX.HTML'))).toBe(false);
  });
});

/**
 * *(M7, D7, review #3)* A served file's real path stays inside the served folder's real path — on EVERY platform:
 * a symlink committed in a repository (git checks them out anywhere) must not let a static server read
 * `~/.claude/.credentials.json`. Directory links are junctions on Windows (no privilege needed); a file symlink
 * needs Developer Mode there — where it cannot be made, the directory variant (always run) covers the rule.
 */
describe('(M7) symlinks and junctions: realpath(file) inside realpath(served folder), every platform', () => {
  let root = '';
  let outside = '';
  const made: string[] = [];
  /** A file symlink; false when Windows refuses it (no Developer Mode / privilege). */
  async function fileLink(target: string, link: string): Promise<boolean> {
    try {
      await fsp.symlink(target, link, 'file');
      made.push(link);
      return true;
    } catch (err) {
      if (WIN && (err as NodeJS.ErrnoException).code === 'EPERM') {
        console.warn(`staticGuard.test: no file symlinks on this Windows (${(err as Error).message}) — the junction cases cover the rule`);
        return false;
      }
      throw err;
    }
  }
  async function dirLink(target: string, link: string): Promise<void> {
    await fsp.symlink(target, link, 'junction'); // (POSIX: an ordinary directory symlink)
    made.push(link);
  }
  beforeAll(async () => {
    const base = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg guard links ü-')));
    root = path.join(base, 'served ✨');
    outside = path.join(base, 'outside');
    await fsp.mkdir(path.join(root, 'sub'), { recursive: true });
    await fsp.mkdir(path.join(root, 'linked index'), { recursive: true });
    await fsp.mkdir(outside, { recursive: true });
    await fsp.writeFile(path.join(root, 'index.html'), 'page');
    await fsp.writeFile(path.join(root, 'sub', 'page.html'), 'sub page');
    await fsp.writeFile(path.join(outside, 'credentials.json'), '{"accessToken":"sk-SECRET"}');
    await fsp.writeFile(path.join(outside, 'index.html'), 'SECRET index');
  });
  afterAll(async () => {
    for (const l of made) await fsp.rm(l, { force: true }).catch(() => fsp.rmdir(l).catch(() => undefined));
    await fsp.rm(path.dirname(root), { recursive: true, force: true });
  });

  it('a junction / directory symlink leading out of the folder is refused, whatever is below it', async () => {
    await dirLink(outside, path.join(root, 'out'));
    expect(fs.readFileSync(path.join(root, 'out', 'credentials.json'), 'utf8')).toContain('SECRET');
    for (const p of ['/out/credentials.json', '/out/', '/out', '/out/missing.js']) expect(await isCanonicalRequest(root, p), p).toBe(false);
  });

  it('a file symlink leading out of the folder is refused (POSIX always; Windows when it may make one)', async () => {
    if (!(await fileLink(path.join(outside, 'credentials.json'), path.join(root, 'k')))) return;
    expect(fs.readFileSync(path.join(root, 'k'), 'utf8')).toContain('SECRET');
    expect(await isCanonicalRequest(root, '/k')).toBe(false);
    // a relative link that climbs out, as git checks it out
    if (await fileLink(path.join('..', '..', 'outside', 'credentials.json'), path.join(root, 'sub', 'rel'))) expect(await isCanonicalRequest(root, '/sub/rel')).toBe(false);
  });

  it("a folder's index.html is checked too: a folder request answered by a linked index.html is refused", async () => {
    if (await fileLink(path.join(outside, 'index.html'), path.join(root, 'linked index', 'index.html'))) {
      expect(await isCanonicalRequest(root, '/linked%20index/')).toBe(false);
    }
    // the folder itself a junction to a folder with an index.html
    await dirLink(outside, path.join(root, 'outdir'));
    expect(await isCanonicalRequest(root, '/outdir/')).toBe(false);
  });

  it('the root page: an index.html that leads out of the folder is refused', async () => {
    const other = path.join(path.dirname(root), 'other root');
    await fsp.mkdir(other, { recursive: true });
    if (await fileLink(path.join(outside, 'index.html'), path.join(other, 'index.html'))) {
      expect(await isCanonicalRequest(other, '/')).toBe(false);
      expect(await isCanonicalRequest(other, '/index.html')).toBe(false);
    } else {
      await dirLink(outside, path.join(other, 'index.html')); // a junction named index.html: not a page to serve from outside
      expect(await isCanonicalRequest(other, '/index.html/credentials.json')).toBe(false);
    }
  });

  it('the served folder may itself be reached through a link (its real path is the reference); real files still pass', async () => {
    const alias = path.join(path.dirname(root), 'alias of served');
    await dirLink(root, alias);
    for (const p of ['/', '/index.html', '/sub/page.html', '/sub/', '/missing.js']) expect(await isCanonicalRequest(alias, p), p).toBe(true);
    expect(await isCanonicalRequest(alias, '/out/credentials.json')).toBe(false);
  });

  it.skipIf(WIN)('(POSIX only: Windows serves a file only under its one real name — see the junction test above) a link to a file INSIDE the folder passes', async () => {
    await fileLink('sub/page.html', path.join(root, 'inner.html'));
    expect(await isCanonicalRequest(root, '/inner.html')).toBe(true);
  });

  it('a dangling link passes (nothing to read: the static server 404s it)', async () => {
    if (await fileLink(path.join(outside, 'gone.json'), path.join(root, 'dangling'))) expect(await isCanonicalRequest(root, '/dangling')).toBe(true);
    else expect(await isCanonicalRequest(root, '/no-such-file')).toBe(true);
  });
});

describe('(M7) isLinkFreeFolder: the way from the project root to a served folder has no link', () => {
  it('a plain folder is; a folder reached through a junction / symlink anywhere on the way is not; missing → false', async () => {
    const base = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg guard chain ü-')));
    try {
      const project = path.join(base, 'project ✨');
      const elsewhere = path.join(base, 'elsewhere');
      await fsp.mkdir(path.join(project, 'agents', 'compiles', 'build', 'b1'), { recursive: true });
      await fsp.mkdir(path.join(elsewhere, 'build', 'latest'), { recursive: true });
      await fsp.mkdir(path.join(elsewhere, 'sub'), { recursive: true });
      expect(await isLinkFreeFolder(project, path.join(project, 'agents', 'compiles', 'build', 'b1'))).toBe(true);
      // the build folder itself a link
      await fsp.symlink(path.join(elsewhere, 'sub'), path.join(project, 'agents', 'compiles', 'build', 'latest'), 'junction');
      expect(await isLinkFreeFolder(project, path.join(project, 'agents', 'compiles', 'build', 'latest'))).toBe(false);
      // a folder on the way a link
      await fsp.mkdir(path.join(project, 'agents2'));
      await fsp.symlink(elsewhere, path.join(project, 'agents2', 'compiles'), 'junction');
      expect(await isLinkFreeFolder(project, path.join(project, 'agents2', 'compiles', 'build', 'latest'))).toBe(false);
      // the project root reached through a link is fine: its real path is the reference
      const alias = path.join(base, 'alias');
      await fsp.symlink(project, alias, 'junction');
      expect(await isLinkFreeFolder(alias, path.join(alias, 'agents', 'compiles', 'build', 'b1'))).toBe(true);
      expect(await isLinkFreeFolder(project, path.join(project, 'agents', 'compiles', 'build', 'nope'))).toBe(false);
      expect(await isLinkFreeFolder(project, path.join(base, 'elsewhere'))).toBe(false);
    } finally {
      for (const l of [path.join(base, 'project ✨', 'agents', 'compiles', 'build', 'latest'), path.join(base, 'project ✨', 'agents2', 'compiles'), path.join(base, 'alias')]) {
        await fsp.rm(l, { force: true }).catch(() => fsp.rmdir(l).catch(() => undefined));
      }
      await fsp.rm(base, { recursive: true, force: true });
    }
  });
});

/**
 * *(M7, round 4, new problem 4)* One anonymous preview request costs work bounded by the real tree, never by the URL:
 * before, a missing path of 7900 segments made 7900 `realpath` calls of up to 15.8 KB each (2 s per request).
 */
describe('(M7, round 4) bounded work per request', () => {
  let root = '';
  beforeAll(async () => {
    root = path.join(fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg guard cost ü-'))), 'served ✨');
    await fsp.mkdir(path.join(root, 'a', 'a'), { recursive: true });
    await fsp.writeFile(path.join(root, 'a', 'a', 'index.html'), 'page');
    await fsp.writeFile(path.join(root, 'file.txt'), 'x');
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await fsp.rm(path.dirname(root), { recursive: true, force: true });
  });
  /** File system calls of the guard during `fn`. */
  async function fsCalls(fn: () => Promise<unknown>): Promise<{ calls: number; bytes: number }> {
    const lstat = vi.spyOn(fsp, 'lstat');
    const realpath = vi.spyOn(fsp, 'realpath');
    const stat = vi.spyOn(fsp, 'stat');
    try {
      await fn();
      const all = [...lstat.mock.calls, ...realpath.mock.calls, ...stat.mock.calls];
      return { calls: all.length, bytes: all.reduce((n, c) => n + String(c[0]).length, 0) };
    } finally {
      lstat.mockRestore();
      realpath.mockRestore();
      stat.mockRestore();
    }
  }

  it('a path over 64 segments or 4096 characters is refused before any file system call (the caller 404s); the check is cheap (cpuMs)', async () => {
    const hostile = '/' + Array.from({ length: 7900 }, () => 'a').join('/'); // 15.8 KB, the verifier's request
    expect(requestSegments(hostile)).toBeNull();
    expect(requestSegments('/' + 'a/'.repeat(MAX_REQUEST_SEGMENTS + 1))).toBeNull();
    expect(requestSegments('/' + 'a/'.repeat(MAX_REQUEST_SEGMENTS))).toHaveLength(MAX_REQUEST_SEGMENTS);
    expect(requestSegments('/' + 'x'.repeat(MAX_REQUEST_PATH))).toBeNull();
    expect(requestSegments('/' + 'x'.repeat(MAX_REQUEST_PATH - 1))).toEqual(['x'.repeat(MAX_REQUEST_PATH - 1)]);
    const under = '/' + 'a%2F'.repeat(1000).slice(0, MAX_REQUEST_PATH - 1); // ≤ 4096 characters, 1000 segments once decoded
    expect(requestSegments(under)).toBeNull();
    expect(cpuMs(() => requestSegments(hostile), { runs: 5 }).ms).toBeLessThan(0.5);
    expect(cpuMs(() => requestSegments(under), { runs: 5 }).ms).toBeLessThan(0.5);
    expect(await fsCalls(() => isCanonicalRequest(root, hostile))).toEqual({ calls: 0, bytes: 0 });
    expect(await isCanonicalRequest(root, hostile)).toBe(false);
  });

  it('a missing path: lstat from the served folder down to the first missing component, then one realpath — not one per segment', async () => {
    const deep = '/a/a/' + Array.from({ length: 62 }, (_, i) => `m${i}`).join('/'); // 64 segments, 2 exist
    expect(await isCanonicalRequest(root, deep)).toBe(true);
    const cost = await fsCalls(() => isCanonicalRequest(root, deep));
    // realpath(root), realpath(full), lstat a, lstat a/a, lstat a/a/m0, realpath(a/a) — the former walk: 64 realpaths
    expect(cost.calls).toBeGreaterThanOrEqual(4); // (the spies see the guard's calls)
    expect(cost.calls).toBeLessThanOrEqual(6);
    // through a file (ENOTDIR) and right below the root
    expect(await isCanonicalRequest(root, '/file.txt/' + 'x/'.repeat(60))).toBe(true);
    expect((await fsCalls(() => isCanonicalRequest(root, '/file.txt/' + 'x/'.repeat(60)))).calls).toBeLessThanOrEqual(5);
    expect(await isCanonicalRequest(root, '/' + 'm/'.repeat(63))).toBe(true);
  });

  it('(round 5) a backslash is a folder separator on Windows only: POSIX refuses a segment that holds one (before any file system call)', async () => {
    expect(requestSegments('/a%5Cb', 'win32')).toEqual(['a', 'b']);
    expect(requestSegments('/x/a%5Cb/c', 'win32')).toEqual(['x', 'a', 'b', 'c']);
    expect(requestSegments('/..%5Cx', 'win32')).toBeNull();
    for (const platform of ['linux', 'darwin'] as const) {
      for (const p of ['/a%5Cb', '/x/a%5Cb/c', '/%5C', '/a%5C', '/..%5Cx']) expect(requestSegments(p, platform), `${platform} ${p}`).toBeNull();
      expect(requestSegments('/a/b', platform)).toEqual(['a', 'b']);
    }
    expect(await fsCalls(() => isCanonicalRequest(root, '/a%5Cb', 'linux'))).toEqual({ calls: 0, bytes: 0 });
  });

  it.skipIf(process.platform === 'win32')("(round 5, POSIX: Windows cannot name a file with a backslash — the pure case above covers its splitting) the verifier's link literally named 'a\\b' leading out of the folder is refused", async () => {
    const secret = path.join(path.dirname(root), 'secret ✨.txt');
    await fsp.writeFile(secret, 'SECRET');
    await fsp.symlink(path.join('..', 'secret ✨.txt'), path.join(root, 'a\\b'));
    expect(fs.readFileSync(path.join(root, 'a\\b'), 'utf8')).toBe('SECRET'); // one name on POSIX
    expect(fs.existsSync(path.join(root, 'a', 'b'))).toBe(false);
    expect(await isCanonicalRequest(root, '/a%5Cb')).toBe(false);
    expect(await isCanonicalRequest(root, '/a%5cb')).toBe(false);
    // a plain file with a backslash is refused too (one rule: no backslash in a POSIX request)
    await fsp.writeFile(path.join(root, 'c\\d.txt'), 'inside');
    expect(await isCanonicalRequest(root, '/c%5Cd.txt')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('(POSIX: a dangling file symlink needs no privilege here; the junction cases above run on Windows) a missing path through a dangling link or a link out of the folder', async () => {
    await fsp.symlink(path.join(path.dirname(root), 'nowhere', 'x'), path.join(root, 'dangling'));
    await fsp.symlink(path.dirname(root), path.join(root, 'up'));
    expect(await isCanonicalRequest(root, '/dangling/more/x.js')).toBe(true); // nothing to read: the static server 404s
    expect(await isCanonicalRequest(root, '/up/missing/x.js')).toBe(false); // the part that exists leads out
    expect(await isCanonicalRequest(root, '/up/missing')).toBe(false);
  });
});
