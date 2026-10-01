import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { findTemplatesDir } from './paths';
import { isTextTemplate, materializeTemplate, substitute, targetRelPath } from './templates';
import { rmrf } from './fsutil';

const WIN = process.platform === 'win32';

const tmpDirs: string[] = [];
async function tmp(prefix = 'hlg-tpl-'): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => rmrf(d)));
});

async function write(file: string, content: string | Buffer, mode?: number): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, content);
  if (mode !== undefined) await fsp.chmod(file, mode);
}

const VARS = { PROJECT_NAME: 'My Proj ü', PROJECT_DESCRIPTION: 'desc: with # and "quotes"', HALUGRAPH_VERSION: '0.1.0', CREATED: '2026-09-28T18:00:00.000Z' };

/** A small template exercising every rule. */
async function makeTemplate(): Promise<string> {
  const t = await tmp('hlg tpl src ü-');
  await write(path.join(t, '_hlg'), 'name: {{PROJECT_NAME}}\nversion: {{HALUGRAPH_VERSION}}\n');
  await write(path.join(t, '_gitignore'), '# {{PROJECT_NAME}}\nnode_modules/\n');
  await write(path.join(t, '_claude', 'settings.json'), '{"x": "{{HALUGRAPH_VERSION}}"}\n');
  await write(path.join(t, 'README.md'), '# {{PROJECT_NAME}}\n{{PROJECT_DESCRIPTION}}\ncreated {{CREATED}} {{UNKNOWN}}\n');
  await write(path.join(t, 'graphs', 'main.yml'), 'description: {{PROJECT_NAME}}\n');
  await write(path.join(t, 'nodes', 'a', 'b.yaml'), 'function: {{PROJECT_NAME}}\n');
  await write(path.join(t, 'app', 'main.js'), 'const x = "{{PROJECT_NAME}}";\n');
  await write(path.join(t, 'img.bin'), Buffer.from([0, 1, 2, ...Buffer.from('{{PROJECT_NAME}}'), 255]));
  await write(path.join(t, 'tools', 'cmd', 'client'), '#!/usr/bin/env python3\n# {{PROJECT_NAME}}\n', 0o644);
  await write(path.join(t, 'scripts', 'run.sh'), '#!/bin/sh\n', 0o750);
  await write(path.join(t, '.DS_Store'), 'junk');
  await write(path.join(t, 'app', 'node_modules', 'dep', 'index.js'), 'junk');
  await write(path.join(t, 'tools', '__pycache__', 'x.pyc'), 'junk');
  return t;
}

describe('targetRelPath', () => {
  it.each([
    ['_hlg', '.hlg'],
    ['_gitignore', '.gitignore'],
    ['_claude/settings.json', '.claude/settings.json'],
    ['a/_b/_c.md', 'a/.b/.c.md'],
    ['plain/file_name.md', 'plain/file_name.md'],
    ['tools/cmd/halugraph-client', 'tools/cmd/halugraph-client'],
  ])('%j → %j', (from, to) => {
    expect(targetRelPath(from)).toBe(to);
  });
});

describe('isTextTemplate', () => {
  it.each([
    ['README.md', true],
    ['graphs/main.yml', true],
    ['nodes/x.yaml', true],
    ['_claude/settings.json', true],
    ['_hlg', true],
    ['_gitignore', true],
    ['a/b/_hlg', true],
    ['app/main.js', false],
    ['app/style.css', false],
    ['index.html', false],
    ['tools/cmd/halugraph-client', false],
    ['img.png', false],
    ['NOTES.MD', true],
  ])('%j → %s', (rel, ok) => {
    expect(isTextTemplate(rel)).toBe(ok);
  });
});

describe('substitute', () => {
  it('replaces known placeholders only, literally', () => {
    expect(substitute('{{A}} {{B}} {{A}} {{C}}', { A: 'x', B: 'y' })).toBe('x y x {{C}}');
    expect(substitute('{{A}}', { A: '$&-$1-$$-$`' })).toBe('$&-$1-$$-$`');
    expect(substitute('', { A: 'x' })).toBe('');
    expect(substitute('{{ A }}', { A: 'x' })).toBe('{{ A }}');
  });
});

describe('materializeTemplate', () => {
  it('maps _ segments to dots, substitutes text files, copies others verbatim', async () => {
    const t = await makeTemplate();
    const target = path.join(await tmp(), 'new project ü');
    const res = await materializeTemplate(t, target, VARS);
    expect(res.skipped).toEqual([]);
    expect(res.created).toEqual([
      '.claude/settings.json',
      '.gitignore',
      '.hlg',
      'README.md',
      'app/main.js',
      'graphs/main.yml',
      'img.bin',
      'nodes/a/b.yaml',
      'scripts/run.sh',
      'tools/cmd/client',
    ]);
    expect(await fsp.readFile(path.join(target, '.hlg'), 'utf8')).toBe('name: My Proj ü\nversion: 0.1.0\n');
    expect(await fsp.readFile(path.join(target, '.gitignore'), 'utf8')).toBe('# My Proj ü\nnode_modules/\n');
    expect(await fsp.readFile(path.join(target, '.claude', 'settings.json'), 'utf8')).toBe('{"x": "0.1.0"}\n');
    expect(await fsp.readFile(path.join(target, 'README.md'), 'utf8')).toBe(
      '# My Proj ü\ndesc: with # and "quotes"\ncreated 2026-09-28T18:00:00.000Z {{UNKNOWN}}\n',
    );
    expect(await fsp.readFile(path.join(target, 'app', 'main.js'), 'utf8')).toBe('const x = "{{PROJECT_NAME}}";\n');
    expect(await fsp.readFile(path.join(target, 'img.bin'))).toEqual(await fsp.readFile(path.join(t, 'img.bin')));
    // tools/cmd/* verbatim (no substitution) and executable
    expect(await fsp.readFile(path.join(target, 'tools', 'cmd', 'client'), 'utf8')).toContain('{{PROJECT_NAME}}');
    // other permission bits preserved (POSIX; Windows has none — chmod is skipped there, files are 0o666;
    // init commits tools/cmd/* as 100755 anyway, see init.test.ts)
    expect((await fsp.stat(path.join(target, 'tools', 'cmd', 'client'))).mode & 0o777).toBe(WIN ? 0o666 : 0o755);
    expect((await fsp.stat(path.join(target, 'scripts', 'run.sh'))).mode & 0o777).toBe(WIN ? 0o666 : 0o750);
  });

  it('skips dev noise (.DS_Store, node_modules, __pycache__)', async () => {
    const t = await makeTemplate();
    const target = await tmp();
    const res = await materializeTemplate(t, target, VARS);
    expect(res.created.some((f) => /DS_Store|node_modules|__pycache__/.test(f))).toBe(false);
  });

  it('never overwrites existing files and is idempotent', async () => {
    const t = await makeTemplate();
    const target = await tmp();
    await write(path.join(target, 'README.md'), 'my own readme');
    await write(path.join(target, '.hlg'), 'mine');
    const first = await materializeTemplate(t, target, VARS);
    expect(first.skipped).toEqual(['.hlg', 'README.md']);
    expect(await fsp.readFile(path.join(target, 'README.md'), 'utf8')).toBe('my own readme');
    const second = await materializeTemplate(t, target, VARS);
    expect(second.created).toEqual([]);
    expect(second.skipped).toEqual([...first.created, ...first.skipped].sort());
  });

  it('treats an existing directory in place of a file as skipped', async () => {
    const t = await makeTemplate();
    const target = await tmp();
    await fsp.mkdir(path.join(target, 'README.md'), { recursive: true });
    const res = await materializeTemplate(t, target, VARS);
    expect(res.skipped).toContain('README.md');
  });

  it('is safe under concurrent runs into the same target (each file created once)', async () => {
    const t = await makeTemplate();
    const target = await tmp();
    const runs = await Promise.all([1, 2, 3, 4].map(() => materializeTemplate(t, target, VARS)));
    const created = runs.flatMap((r) => r.created);
    expect(new Set(created).size).toBe(created.length);
    expect(created.sort()).toEqual(runs[0].created.concat(runs[0].skipped).sort());
    expect(await fsp.readFile(path.join(target, '.hlg'), 'utf8')).toBe('name: My Proj ü\nversion: 0.1.0\n');
  });

  it('reports the files of a template folder as skipped when a file blocks that folder', async () => {
    const t = await makeTemplate();
    const target = await tmp();
    await write(path.join(target, 'nodes'), 'a file where the template has a folder');
    const res = await materializeTemplate(t, target, VARS);
    expect(res.skipped).toEqual(['nodes/a/b.yaml']);
    expect(res.created).toContain('graphs/main.yml');
    expect(await fsp.readFile(path.join(target, 'nodes'), 'utf8')).toBe('a file where the template has a folder');
  });

  it('a file blocking a folder deeper down: its files are skipped, the rest is created (Windows reports ENOENT there, POSIX ENOTDIR)', async () => {
    const t = await makeTemplate();
    const target = await tmp();
    await write(path.join(target, 'nodes', 'a'), 'a file where the template has nodes/a/');
    const res = await materializeTemplate(t, target, VARS);
    expect(res.skipped).toEqual(['nodes/a/b.yaml']);
    expect(res.created).toContain('graphs/main.yml');
    expect(await fsp.readFile(path.join(target, 'nodes', 'a'), 'utf8')).toBe('a file where the template has nodes/a/');
  });

  it('creates empty folders of the template', async () => {
    const t = await tmp();
    await fsp.mkdir(path.join(t, 'empty', '_inner'), { recursive: true });
    const target = await tmp();
    const res = await materializeTemplate(t, target, VARS);
    expect(res.created).toEqual([]);
    expect((await fsp.stat(path.join(target, 'empty', '.inner'))).isDirectory()).toBe(true);
  });

  it('rejects a missing template directory', async () => {
    const target = await tmp();
    await expect(materializeTemplate(path.join(target, 'nope'), target, VARS)).rejects.toThrow();
  });

  it('seeds the real project template without leaving known placeholders', async () => {
    const target = await tmp('hlg real tpl ü-');
    const res = await materializeTemplate(findTemplatesDir(), target, VARS);
    expect(res.created).toContain('.hlg');
    expect(res.created).toContain('.gitignore');
    expect(res.created).toContain('graphs/main.yml');
    expect(res.created).toContain('tools/cmd/halugraph-client');
    expect(res.created.some((f) => f.startsWith('.claude/'))).toBe(true);
    expect(res.created.some((f) => f.split('/').some((s) => s.startsWith('_')))).toBe(false);
    // (Windows: no executable bit — init commits it as 100755, see init.test.ts)
    expect((await fsp.stat(path.join(target, 'tools', 'cmd', 'halugraph-client'))).mode & 0o111).toBe(WIN ? 0 : 0o111);
    for (const rel of res.created.filter(isTextTemplateTarget)) {
      const text = await fsp.readFile(path.join(target, rel), 'utf8');
      expect(text, rel).not.toMatch(/\{\{(PROJECT_NAME|PROJECT_DESCRIPTION|HALUGRAPH_VERSION|CREATED)\}\}/);
    }
  });
});

function isTextTemplateTarget(rel: string): boolean {
  return /\.(md|ya?ml|json)$/i.test(rel) || rel === '.hlg' || rel === '.gitignore';
}
