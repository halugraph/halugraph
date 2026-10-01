/**
 * staticGuard.ts: a static file is served under its ONE real name (M4, spec §10 security). The segment
 * rules are pure (both platforms tested everywhere); the on-disk check runs against real files — on
 * Windows with real 8.3 short names and streams, elsewhere it must change nothing.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { aliasSegmentProblem, isCanonicalRequest } from './staticGuard';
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
