import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { rmrf } from './fsutil';
import {
  AGENTS_DIR,
  BUILDS_DIR,
  COMPILES_DIR,
  GRAPHS_DIR,
  INSTANCE_FILE,
  LATEST_BUILD,
  NODES_DIR,
  SOCKET_FILE,
  StoreError,
  UTIL_DIR,
  HLG_FILE,
  WINDOWS_RESERVED_NAMES,
  canonicalRoot,
  entityFile,
  existingEntityFiles,
  existsWithExactCase,
  findTemplatesDir,
  findUiDir,
  graphFile,
  isInside,
  isStoreError,
  nodeFile,
  nonPortableNameProblem,
  relPath,
  safeJoin,
  stripWin32Prefix,
} from './paths';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');

const tmpDirs: string[] = [];
async function tmp(prefix = 'hlg-paths-'): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => rmrf(d)));
});

async function touch(file: string, content = ''): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, content);
}

describe('constants', () => {
  it('match the project layout of the spec (§2)', () => {
    expect(HLG_FILE).toBe('.hlg');
    expect(GRAPHS_DIR).toBe('graphs');
    expect(NODES_DIR).toBe('nodes');
    expect(AGENTS_DIR).toBe('agents');
    expect(COMPILES_DIR).toBe('agents/compiles');
    expect(BUILDS_DIR).toBe('agents/compiles/build');
    expect(UTIL_DIR).toBe('util');
    expect(LATEST_BUILD).toBe('latest');
    expect(INSTANCE_FILE).toBe('util/instance.json');
    expect(SOCKET_FILE).toBe('util/halugraph.sock');
  });
});

describe('StoreError', () => {
  it('carries status and hint and is recognisable', () => {
    const e = new StoreError(404, 'missing', 'create it first');
    expect(e).toBeInstanceOf(Error);
    expect(e.status).toBe(404);
    expect(e.hint).toBe('create it first');
    expect(e.message).toBe('missing');
    expect(e.name).toBe('StoreError');
    expect(isStoreError(e)).toBe(true);
    expect(isStoreError(new Error('x'))).toBe(false);
    expect(isStoreError(null)).toBe(false);
    expect(new StoreError(400, 'no hint').hint).toBeUndefined();
  });
});

describe('findTemplatesDir', () => {
  it('finds templates/project of this repo from the source tree', () => {
    const dir = findTemplatesDir();
    expect(dir).toBe(path.join(REPO, 'templates', 'project'));
    expect(fs.existsSync(path.join(dir, '_hlg'))).toBe(true);
  });

  it('searches upward from a given start directory (bundled dist/server layout)', async () => {
    const app = await tmp('hlg app with spaces ü-');
    await touch(path.join(app, 'templates', 'project', '_hlg'), 'x');
    await fsp.mkdir(path.join(app, 'dist', 'server'), { recursive: true });
    expect(findTemplatesDir(path.join(app, 'dist', 'server'))).toBe(path.join(app, 'templates', 'project'));
  });

  it('ignores a templates/project that is a file, not a directory', async () => {
    const app = await tmp();
    await touch(path.join(app, 'inner', 'templates', 'project'), 'not a dir');
    await touch(path.join(app, 'templates', 'project', '_hlg'), 'x');
    expect(findTemplatesDir(path.join(app, 'inner', 'deeper'))).toBe(path.join(app, 'templates', 'project'));
  });

  it('throws a clear error when nothing is found', async () => {
    const dir = await tmp();
    // os.tmpdir() and its parents have no templates/project folder
    expect(() => findTemplatesDir(dir)).toThrow(/templates\/project/);
  });

  it('works from an esbuild bundle placed at <app>/dist/server/cli.mjs', async () => {
    const app = await tmp('hlg-bundle-');
    const entry = path.join(app, 'entry.ts');
    await fsp.writeFile(entry, `import { findTemplatesDir } from ${JSON.stringify(path.join(HERE, 'paths'))};\nconsole.log(findTemplatesDir());\n`);
    const outfile = path.join(app, 'dist', 'server', 'cli.mjs');
    await build({ entryPoints: [entry], outfile, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' });
    await touch(path.join(app, 'templates', 'project', 'README.md'), '# x');
    const out = execFileSync(process.execPath, [outfile], { encoding: 'utf8' }).trim();
    expect(out).toBe(path.join(app, 'templates', 'project'));
  });
});

describe('findUiDir', () => {
  const saved = process.env.HALUGRAPH_UI_DIR;
  afterEach(() => {
    if (saved === undefined) delete process.env.HALUGRAPH_UI_DIR;
    else process.env.HALUGRAPH_UI_DIR = saved;
  });

  it('prefers an explicit override that contains index.html', async () => {
    const ui = await tmp('hlg ui ü-');
    await touch(path.join(ui, 'index.html'), '<html>');
    process.env.HALUGRAPH_UI_DIR = '/nonexistent/elsewhere';
    expect(findUiDir(ui)).toBe(ui);
  });

  it('returns null for an override without index.html', async () => {
    const ui = await tmp();
    expect(findUiDir(ui)).toBeNull();
    expect(findUiDir(path.join(ui, 'missing'))).toBeNull();
  });

  it('uses HALUGRAPH_UI_DIR when no override is given', async () => {
    const ui = await tmp();
    await touch(path.join(ui, 'index.html'), '<html>');
    process.env.HALUGRAPH_UI_DIR = ui;
    expect(findUiDir()).toBe(ui);
    expect(findUiDir('')).toBe(ui);
  });

  it('searches upward for dist/ui/index.html from a start directory', async () => {
    const app = await tmp();
    delete process.env.HALUGRAPH_UI_DIR;
    await touch(path.join(app, 'dist', 'ui', 'index.html'), '<html>');
    await fsp.mkdir(path.join(app, 'dist', 'server'), { recursive: true });
    expect(findUiDir(undefined, path.join(app, 'dist', 'server'))).toBe(path.join(app, 'dist', 'ui'));
  });

  it('returns null when no UI build exists anywhere up the tree', async () => {
    const dir = await tmp();
    delete process.env.HALUGRAPH_UI_DIR;
    expect(findUiDir(undefined, dir)).toBeNull();
  });
});

describe('safeJoin', () => {
  const root = path.join(os.tmpdir(), 'hlg root with space');

  it('joins relative paths inside the root', () => {
    expect(safeJoin(root, 'graphs/main.yml')).toBe(path.join(root, 'graphs', 'main.yml'));
    expect(safeJoin(root, 'a/../b')).toBe(path.join(root, 'b'));
    expect(safeJoin(root, 'ü nicode/ä.yml')).toBe(path.join(root, 'ü nicode', 'ä.yml'));
    expect(safeJoin(root, '')).toBe(path.resolve(root));
    expect(safeJoin(root, '.')).toBe(path.resolve(root));
  });

  it.each(['../x', '..', 'a/../../b', '/abs', '/etc/passwd', 'a/b/../../../c', 'x\0y'])('rejects %j', (rel) => {
    expect(() => safeJoin(root, rel)).toThrow(StoreError);
    try {
      safeJoin(root, rel);
    } catch (e) {
      expect((e as StoreError).status).toBe(400);
    }
  });

  it('rejects a sibling directory sharing the root as a prefix', () => {
    expect(() => safeJoin(root, `../${path.basename(root)}-evil/x`)).toThrow(StoreError);
  });

  it.each(['C:\\x', 'c:/x', 'C:x', '\\x', '\\\\srv\\share\\x', '//srv/share/x', '\\\\?\\C:\\x', 'a:b', 'graphs/main.yml:stream', '..\\x', 'a\\..\\..\\b'])(
    'rejects %j on every platform (Windows drives, UNC, streams, backslash traversal)',
    (rel) => {
      for (const platform of ['linux', 'win32'] as const) {
        const base = platform === 'win32' ? 'C:\\Users\\artist\\my synth' : '/home/artist/my synth';
        expect(() => safeJoin(base, rel, platform), `${platform} ${rel}`).toThrow(StoreError);
      }
    },
  );

  it('win32 rules (tested on every platform): Windows paths out, trailing dots / spaces of a segment are refused (Windows drops them)', () => {
    const base = 'C:\\Users\\artist\\my synth';
    expect(safeJoin(base, 'graphs/a b/main.yml', 'win32')).toBe('C:\\Users\\artist\\my synth\\graphs\\a b\\main.yml');
    expect(safeJoin(base, './graphs/../nodes/x.yaml', 'win32')).toBe('C:\\Users\\artist\\my synth\\nodes\\x.yaml');
    for (const rel of ['graphs/a./x.yml', 'graphs/a /x.yml', 'x.', 'x ', 'graphs/...']) {
      expect(() => safeJoin(base, rel, 'win32'), rel).toThrow(StoreError);
      expect(() => safeJoin('/p', rel, 'linux'), rel).not.toThrow(); // legal (and distinct) names on POSIX
    }
    expect(safeJoin('/home/a', 'graphs/a./x.yml', 'linux')).toBe('/home/a/graphs/a./x.yml');
  });
});

describe('isInside / stripWin32Prefix (pure, both platforms tested everywhere)', () => {
  it.each([
    // [child, parent, expected]
    ['C:\\Proj\\graphs\\a.yml', 'C:\\Proj', true],
    ['c:\\proj\\GRAPHS\\a.yml', 'C:\\Proj', true], // case-insensitive, drive letter too
    ['C:/Proj/graphs/a.yml', 'c:\\proj\\', true], // both separators, trailing separator
    ['C:\\Proj', 'C:\\Proj', true],
    ['C:\\Proj\\..\\Other', 'C:\\Proj', false],
    ['C:\\Project2\\x', 'C:\\Proj', false], // shares the prefix, but a sibling
    ['D:\\Proj\\x', 'C:\\Proj', false], // another drive
    ['C:\\Proj\\..foo', 'C:\\Proj', true], // a name starting with dots is inside
    ['\\\\?\\C:\\Proj\\x', 'C:\\Proj', true], // long-path prefix
    ['C:\\Proj\\x', '\\\\?\\c:\\proj', true],
    ['\\\\.\\C:\\Proj\\x', 'C:\\Proj', true], // device-namespace prefix
    ['\\\\srv\\share\\proj\\x', '\\\\SRV\\Share\\proj', true], // UNC
    ['\\\\?\\UNC\\srv\\share\\proj\\x', '\\\\srv\\share\\proj', true],
    ['\\\\srv\\other\\proj\\x', '\\\\srv\\share\\proj', false],
    ['\\\\wsl.localhost\\Ubuntu\\home\\a\\p\\x', '\\\\wsl.localhost\\Ubuntu\\home\\a\\p', true],
    ['C:\\Proj\\x', '\\\\srv\\share', false],
  ])('win32: %j inside %j → %j', (child, parent, expected) => {
    expect(isInside(child, parent, 'win32')).toBe(expected);
  });

  it.each([
    ['/home/a/proj/graphs/x.yml', '/home/a/proj', true],
    ['/home/a/proj', '/home/a/proj/', true],
    ['/home/a/Proj/x', '/home/a/proj', false], // POSIX paths are case-sensitive
    ['/home/a/proj2/x', '/home/a/proj', false],
    ['/home/a/proj/../other', '/home/a/proj', false],
    ['/home/a/proj/..foo', '/home/a/proj', true],
    ['/home/a/proj/a\\..\\..\\x', '/home/a/proj', true], // a backslash is an ordinary character on POSIX
  ])('posix: %j inside %j → %j', (child, parent, expected) => {
    expect(isInside(child, parent, 'linux')).toBe(expected);
    expect(isInside(child, parent, 'darwin')).toBe(expected);
  });

  it('stripWin32Prefix', () => {
    expect(stripWin32Prefix('\\\\?\\C:\\x\\y')).toBe('C:\\x\\y');
    expect(stripWin32Prefix('//?/c:/x')).toBe('c:/x');
    expect(stripWin32Prefix('\\\\.\\D:\\x')).toBe('D:\\x');
    expect(stripWin32Prefix('\\\\?\\UNC\\srv\\share\\x')).toBe('\\\\srv\\share\\x');
    expect(stripWin32Prefix('\\\\?\\unc\\srv\\share')).toBe('\\\\srv\\share');
    expect(stripWin32Prefix('\\\\.\\pipe\\halugraph-abc')).toBe('\\\\.\\pipe\\halugraph-abc'); // not a drive / UNC path
    expect(stripWin32Prefix('C:\\x')).toBe('C:\\x');
    expect(stripWin32Prefix('\\\\srv\\share')).toBe('\\\\srv\\share');
    expect(stripWin32Prefix('/home/a')).toBe('/home/a');
  });

  it('the real platform: a temp folder and its children', async () => {
    const dir = await tmp('hlg inside ü-');
    expect(isInside(path.join(dir, 'a', 'b'), dir)).toBe(true);
    expect(isInside(path.dirname(dir), dir)).toBe(false);
    // Windows: the same folder spelled in another case is the same folder
    expect(isInside(path.join(dir.toUpperCase(), 'x'), dir)).toBe(process.platform === 'win32');
  });
});

describe('nonPortableNameProblem (names Windows cannot store — refused at create time on every platform)', () => {
  it.each(['con', 'CON', 'Aux', 'nul', 'prn', 'com1', 'COM9', 'lpt0', 'lpt5', 'con.v2', 'synth/con', 'aux/voice', 'a/b/NUL.x', 'folder./x', 'a./b/c'])('%j is not portable', (name) => {
    expect(nonPortableNameProblem(name)).toMatch(/Windows/);
  });

  it.each(['main', 'console', 'icon', 'auxiliary', 'nullable', 'com', 'com10', 'lpt', 'x.con', 'synth/voice', 'a.b/c', '_con', 'con_', 'a-con'])('%j is portable', (name) => {
    expect(nonPortableNameProblem(name)).toBeNull();
  });

  it('lists every reserved device name once', () => {
    expect(WINDOWS_RESERVED_NAMES).toHaveLength(24);
    expect(new Set(WINDOWS_RESERVED_NAMES).size).toBe(24);
  });
});

describe('graphFile / nodeFile / entityFile', () => {
  it('returns the default extension for new files (graphs .yml, nodes .yaml)', async () => {
    const root = await tmp();
    expect(graphFile(root, 'main')).toBe(path.join(root, 'graphs', 'main.yml'));
    expect(nodeFile(root, 'audio/dac')).toBe(path.join(root, 'nodes', 'audio', 'dac.yaml'));
    expect(entityFile(root, 'graph', 'synth/voice')).toEqual({
      abs: path.join(root, 'graphs', 'synth', 'voice.yml'),
      rel: 'graphs/synth/voice.yml',
      exists: false,
    });
  });

  it('resolves an existing file with the other extension', async () => {
    const root = await tmp();
    await touch(path.join(root, 'graphs', 'a.yaml'));
    await touch(path.join(root, 'nodes', 'x', 'b.yml'));
    expect(graphFile(root, 'a')).toBe(path.join(root, 'graphs', 'a.yaml'));
    expect(nodeFile(root, 'x/b')).toBe(path.join(root, 'nodes', 'x', 'b.yml'));
    expect(entityFile(root, 'node', 'x/b')).toEqual({ abs: path.join(root, 'nodes', 'x', 'b.yml'), rel: 'nodes/x/b.yml', exists: true });
  });

  it('prefers .yml for graphs and .yaml for nodes when both exist', async () => {
    const root = await tmp();
    await touch(path.join(root, 'graphs', 'a.yml'));
    await touch(path.join(root, 'graphs', 'a.yaml'));
    await touch(path.join(root, 'nodes', 'a.yml'));
    await touch(path.join(root, 'nodes', 'a.yaml'));
    expect(graphFile(root, 'a')).toBe(path.join(root, 'graphs', 'a.yml'));
    expect(nodeFile(root, 'a')).toBe(path.join(root, 'nodes', 'a.yaml'));
    expect(existingEntityFiles(root, 'graph', 'a')).toEqual([path.join(root, 'graphs', 'a.yml'), path.join(root, 'graphs', 'a.yaml')]);
    expect(existingEntityFiles(root, 'node', 'a')).toEqual([path.join(root, 'nodes', 'a.yaml'), path.join(root, 'nodes', 'a.yml')]);
    expect(existingEntityFiles(root, 'node', 'none')).toEqual([]);
  });

  it('finds only the exact spelling: a case variant is another entity (also on a case-insensitive disk)', async () => {
    const root = await tmp();
    await touch(path.join(root, 'graphs', 'main.yml'), 'main');
    await touch(path.join(root, 'graphs', 'Synth', 'voice.yml'));
    expect(entityFile(root, 'graph', 'main').exists).toBe(true);
    for (const name of ['Main', 'MAIN', 'synth/voice', 'Synth/Voice']) {
      expect(existingEntityFiles(root, 'graph', name), name).toEqual([]);
      expect(entityFile(root, 'graph', name).exists, name).toBe(false);
    }
    expect(existingEntityFiles(root, 'graph', 'Synth/voice')).toEqual([path.join(root, 'graphs', 'Synth', 'voice.yml')]);
    expect(existsWithExactCase(root, 'graphs/Synth/voice.yml')).toBe(true);
    expect(existsWithExactCase(root, 'graphs/synth/voice.yml')).toBe(false);
    expect(existsWithExactCase(root, 'graphs/missing/x.yml')).toBe(false);
    expect(existsWithExactCase(root, '')).toBe(true);
  });

  it('ignores a directory named like the file', async () => {
    const root = await tmp();
    await fsp.mkdir(path.join(root, 'graphs', 'odd.yml'), { recursive: true });
    expect(entityFile(root, 'graph', 'odd').exists).toBe(false);
  });

  it.each(['', '../x', '/abs', 'a/../../b', 'a//b', 'a/', 'with space', 'ünicode', '__proto__', 'a/./b', '.hidden'])(
    'rejects invalid name %j with StoreError 400',
    async (name) => {
      const root = await tmp();
      for (const fn of [() => graphFile(root, name), () => nodeFile(root, name), () => entityFile(root, 'graph', name)]) {
        try {
          fn();
          expect.unreachable(`accepted ${JSON.stringify(name)}`);
        } catch (e) {
          expect(isStoreError(e)).toBe(true);
          expect((e as StoreError).status).toBe(400);
          expect((e as StoreError).hint).toBeTruthy();
        }
      }
    },
  );
});

describe('relPath / canonicalRoot', () => {
  it('returns posix project-relative paths', () => {
    const root = path.join(os.tmpdir(), 'r');
    expect(relPath(root, path.join(root, 'graphs', 'a b', 'c.yml'))).toBe('graphs/a b/c.yml');
    expect(relPath(root, root)).toBe('');
  });

  it('resolves symlinks of existing roots and keeps missing ones absolute', async () => {
    const real = await tmp();
    const link = path.join(await tmp(), 'link');
    await fsp.symlink(real, link);
    expect(canonicalRoot(link)).toBe(fs.realpathSync(real));
    const missing = path.join(real, 'not', 'yet');
    expect(canonicalRoot(missing)).toBe(path.join(fs.realpathSync(real), 'not', 'yet'));
    expect(path.isAbsolute(canonicalRoot('relative/dir'))).toBe(true);
  });

  // Windows (pure, injected realpaths — runs everywhere): the root takes the on-disk case of the real
  // folder (fs.realpathSync.native), so ProjectInfo.root, instance keys and printed lines are the same
  // whatever the user typed; but a drive the user works on (subst, a mapped network drive) is kept —
  // the native path would be another drive or a UNC path (cmd.exe cannot `cd` to one; git and Claude Code
  // would see a different path than the user).
  describe('win32 (pure)', () => {
    const DISK = 'C:\\Users\\Artist\\My Synth ü';
    /** A fake Windows disk: `existing` spellings (lower-cased keys) → [JS realpath, native realpath]. */
    function fakeDisk(map: Record<string, [string | null, string | null]>) {
      const get = (p: string, i: 0 | 1): string => {
        const hit = map[path.win32.resolve(p).toLowerCase()];
        const v = hit?.[i];
        if (v == null) throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' });
        return v;
      };
      return { js: (p: string) => get(p, 0), native: (p: string) => get(p, 1) };
    }
    const lc = (s: string): string => s.toLowerCase();

    it.each([
      ['as typed, other case', lc(DISK)],
      ['drive letter lower-case', `c${DISK.slice(1)}`],
      ['forward slashes', DISK.replace(/\\/g, '/')],
      ['\\\\?\\ prefix (the JS realpath fails on it: EISDIR)', `\\\\?\\${lc(DISK)}`],
    ])('a local drive path takes the on-disk case (%s)', (_what, typed) => {
      const disk = fakeDisk({ [lc(DISK)]: [path.win32.resolve(typed.replace(/^\\\\\?\\/, '')), DISK] });
      expect(canonicalRoot(typed, 'win32', disk)).toBe(DISK);
    });

    it('a missing tail is kept as typed below the on-disk case of the part that exists', () => {
      const disk = fakeDisk({ [lc(DISK)]: [lc(DISK), DISK] });
      expect(canonicalRoot(`${lc(DISK)}\\Not\\yet`, 'win32', disk)).toBe(`${DISK}\\Not\\yet`);
    });

    it('a subst drive keeps its letter, with the on-disk case of the folders below it', () => {
      const disk = fakeDisk({ 'q:\\my synth ü': ['q:\\my synth ü', DISK], 'q:\\': ['q:\\', 'C:\\Users\\Artist\\'] });
      expect(canonicalRoot('q:\\my synth ü', 'win32', disk)).toBe('Q:\\My Synth ü');
      expect(canonicalRoot('q:\\', 'win32', disk)).toBe('Q:\\');
    });

    it('a mapped network drive keeps its letter (never the \\\\server\\share path it resolves to)', () => {
      const disk = fakeDisk({ 'r:\\projects\\synth': ['r:\\projects\\synth', '\\\\nas\\Share\\Projects\\Synth'] });
      expect(canonicalRoot('r:\\projects\\synth', 'win32', disk)).toBe('R:\\Projects\\Synth');
    });

    it('a UNC path stays a UNC path, with the on-disk case', () => {
      const disk = fakeDisk({ '\\\\nas\\share\\projects\\synth': ['\\\\nas\\share\\projects\\synth', '\\\\nas\\share\\Projects\\Synth'] });
      expect(canonicalRoot('\\\\nas\\share\\projects\\synth', 'win32', disk)).toBe('\\\\nas\\share\\Projects\\Synth');
    });

    it('a junction / symlink to another drive resolves to its target (both realpaths agree on the drive)', () => {
      const disk = fakeDisk({ 'c:\\link': ['D:\\real\\synth', 'D:\\Real\\Synth'] });
      expect(canonicalRoot('C:\\link', 'win32', disk)).toBe('D:\\Real\\Synth');
    });

    it('when the drives differ and the folders do not line up, the JS realpath is used (drive letter upper-cased)', () => {
      const disk = fakeDisk({ 'q:\\a\\b': ['q:\\a\\b', 'C:\\x\\y'] });
      expect(canonicalRoot('q:\\a\\b', 'win32', disk)).toBe('Q:\\a\\b');
    });

    it('a file system without a native realpath (some RAM disks / virtual drives) falls back to the JS realpath', () => {
      const disk = fakeDisk({ 'z:\\proj': ['z:\\proj', null] });
      expect(canonicalRoot('z:\\proj', 'win32', disk)).toBe('Z:\\proj');
    });

    it('POSIX (also macOS) is unchanged: the JS realpath, the native one is never asked', () => {
      const native = vi.fn(() => '/Wrong');
      expect(canonicalRoot('/home/a/../a/proj', 'linux', { js: (p) => p, native })).toBe('/home/a/proj');
      expect(canonicalRoot('/Users/a/proj', 'darwin', { js: (p) => p, native })).toBe('/Users/a/proj');
      expect(native).not.toHaveBeenCalled();
    });
  });

  it.runIf(process.platform === 'win32')('Windows (real disk): a root typed in another case gets the on-disk case', async () => {
    const real = fs.realpathSync.native(await tmp('hlg-paths-Case Ü-'));
    const typed = real.toLowerCase();
    expect(typed).not.toBe(real);
    expect(canonicalRoot(typed)).toBe(real);
    expect(canonicalRoot(`${typed}\\Not Yet`)).toBe(`${real}\\Not Yet`);
    expect(canonicalRoot(`\\\\?\\${typed}`)).toBe(real);
  });

  // Windows (real subst drive): a free letter is claimed atomically by `subst` itself (it fails when the
  // letter is taken), and released in finally.
  it.runIf(process.platform === 'win32')('Windows (real subst drive): the drive letter is kept, the folders get the on-disk case', async () => {
    const base = fs.realpathSync.native(await tmp('hlg-paths-subst-'));
    await fsp.mkdir(path.join(base, 'My Synth ü'));
    let letter: string | null = null;
    for (const l of 'PONMLKJIHG') {
      try {
        execFileSync('subst', [`${l}:`, base], { stdio: 'ignore' });
        letter = l;
        break;
      } catch {
        // taken
      }
    }
    expect(letter, 'a free drive letter for subst').not.toBeNull();
    try {
      expect(fs.realpathSync.native(`${letter}:\\my synth ü`)).toBe(path.join(base, 'My Synth ü')); // what native alone would give
      expect(canonicalRoot(`${letter!.toLowerCase()}:\\my synth ü`)).toBe(`${letter}:\\My Synth ü`);
    } finally {
      execFileSync('subst', [`${letter}:`, '/D'], { stdio: 'ignore' });
    }
  });
});
