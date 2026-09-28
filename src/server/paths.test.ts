import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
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
  VG_FILE,
  canonicalRoot,
  entityFile,
  existingEntityFiles,
  findTemplatesDir,
  findUiDir,
  graphFile,
  isStoreError,
  nodeFile,
  relPath,
  safeJoin,
} from './paths';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');

const tmpDirs: string[] = [];
async function tmp(prefix = 'vg-paths-'): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => fsp.rm(d, { recursive: true, force: true })));
});

async function touch(file: string, content = ''): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, content);
}

describe('constants', () => {
  it('match the project layout of the spec (§2)', () => {
    expect(VG_FILE).toBe('.vg');
    expect(GRAPHS_DIR).toBe('graphs');
    expect(NODES_DIR).toBe('nodes');
    expect(AGENTS_DIR).toBe('agents');
    expect(COMPILES_DIR).toBe('agents/compiles');
    expect(BUILDS_DIR).toBe('agents/compiles/build');
    expect(UTIL_DIR).toBe('util');
    expect(LATEST_BUILD).toBe('latest');
    expect(INSTANCE_FILE).toBe('util/instance.json');
    expect(SOCKET_FILE).toBe('util/vibegraph.sock');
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
    expect(fs.existsSync(path.join(dir, '_vg'))).toBe(true);
  });

  it('searches upward from a given start directory (bundled dist/server layout)', async () => {
    const app = await tmp('vg app with spaces ü-');
    await touch(path.join(app, 'templates', 'project', '_vg'), 'x');
    await fsp.mkdir(path.join(app, 'dist', 'server'), { recursive: true });
    expect(findTemplatesDir(path.join(app, 'dist', 'server'))).toBe(path.join(app, 'templates', 'project'));
  });

  it('ignores a templates/project that is a file, not a directory', async () => {
    const app = await tmp();
    await touch(path.join(app, 'inner', 'templates', 'project'), 'not a dir');
    await touch(path.join(app, 'templates', 'project', '_vg'), 'x');
    expect(findTemplatesDir(path.join(app, 'inner', 'deeper'))).toBe(path.join(app, 'templates', 'project'));
  });

  it('throws a clear error when nothing is found', async () => {
    const dir = await tmp();
    // os.tmpdir() and its parents have no templates/project folder
    expect(() => findTemplatesDir(dir)).toThrow(/templates\/project/);
  });

  it('works from an esbuild bundle placed at <app>/dist/server/cli.mjs', async () => {
    const app = await tmp('vg-bundle-');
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
  const saved = process.env.VIBEGRAPH_UI_DIR;
  afterEach(() => {
    if (saved === undefined) delete process.env.VIBEGRAPH_UI_DIR;
    else process.env.VIBEGRAPH_UI_DIR = saved;
  });

  it('prefers an explicit override that contains index.html', async () => {
    const ui = await tmp('vg ui ü-');
    await touch(path.join(ui, 'index.html'), '<html>');
    process.env.VIBEGRAPH_UI_DIR = '/nonexistent/elsewhere';
    expect(findUiDir(ui)).toBe(ui);
  });

  it('returns null for an override without index.html', async () => {
    const ui = await tmp();
    expect(findUiDir(ui)).toBeNull();
    expect(findUiDir(path.join(ui, 'missing'))).toBeNull();
  });

  it('uses VIBEGRAPH_UI_DIR when no override is given', async () => {
    const ui = await tmp();
    await touch(path.join(ui, 'index.html'), '<html>');
    process.env.VIBEGRAPH_UI_DIR = ui;
    expect(findUiDir()).toBe(ui);
    expect(findUiDir('')).toBe(ui);
  });

  it('searches upward for dist/ui/index.html from a start directory', async () => {
    const app = await tmp();
    delete process.env.VIBEGRAPH_UI_DIR;
    await touch(path.join(app, 'dist', 'ui', 'index.html'), '<html>');
    await fsp.mkdir(path.join(app, 'dist', 'server'), { recursive: true });
    expect(findUiDir(undefined, path.join(app, 'dist', 'server'))).toBe(path.join(app, 'dist', 'ui'));
  });

  it('returns null when no UI build exists anywhere up the tree', async () => {
    const dir = await tmp();
    delete process.env.VIBEGRAPH_UI_DIR;
    expect(findUiDir(undefined, dir)).toBeNull();
  });
});

describe('safeJoin', () => {
  const root = path.join(os.tmpdir(), 'vg root with space');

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
});
