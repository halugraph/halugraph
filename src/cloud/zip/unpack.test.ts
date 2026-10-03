import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { removeTree } from '../../server/testSpawn';
import type { ZipWriteEntry } from './types';
import { treeOf, unpack, type TreeEntry } from './unpackOracle';
import { createZipWriter } from './write';

// The writer's output unpacked by the extractors users have, compared byte for byte (spec §13.15 Readers, C4): on
// Linux Info-ZIP unzip; on Windows tar.exe (bsdtar) — the only test of src/cloud that runs on Windows, through
// `node scripts/win-test.mjs --key zip-codec -- npx vitest run --project node src/cloud/zip/unpack.test.ts`.
const WIN = process.platform === 'win32';
const T = new Date('2026-10-03T06:00:00Z');

let dir: string;
beforeEach(async () => {
  dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg zip unpack ü-')));
});
afterEach(async () => {
  await removeTree(dir);
});

/** A small project with a git repository (no links: Windows needs a privilege for them). */
async function sourceTree(root: string): Promise<void> {
  const files: Record<string, string | Buffer> = {
    '.hlg': 'halugraph: 0.1.0\nname: unpack\n',
    'graphs/main.yaml': 'nodes: []\n'.repeat(30),
    'graphs/é ü/ö.yaml': 'unicode\n',
    // Windows tar.exe (bsdtar 3.8.8, Windows 11 NT 10.0.26200) passes names through the ANSI code page: it skips one
    // outside it ("Archive entry has empty or unreadable filename" — also in archives of PowerShell and 7-Zip) and
    // composes an NFD name into NFC; Explorer and Expand-Archive keep both (measured 2026-10-03). So the CJK, emoji
    // and NFD names are Linux-only here.
    ...(WIN ? {} : { 'graphs/日本語.yaml': 'cjk\n', 'assets/🎵.txt': 'emoji\n', ['graphs/e\u0301-nfd.yaml']: 'nfd\n' }),
    'a space/b space.txt': 'spaces\n',
    'deep/1/2/3/4/5/6/7/leaf.txt': 'deep\n',
    'assets/blob.bin': Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 7919) & 0xff)),
    'assets/picture.png': Buffer.from('not a png, stored by name\n'),
    'empty.txt': '',
    'tools/cmd/run': '#!/bin/sh\necho run\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    await fsp.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fsp.writeFile(path.join(root, rel), body);
  }
  await fsp.chmod(path.join(root, 'tools/cmd/run'), 0o755);
  await fsp.mkdir(path.join(root, 'empty-folder'));
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: dir, USERPROFILE: dir, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' };
  const git = (...a: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', ...a], { cwd: root, env, stdio: 'pipe' });
  git('init', '-q', '--template=');
  git('add', '-A');
  git('commit', '-qm', 'first');
  git('gc', '-q');
  await fsp.writeFile(path.join(root, 'graphs/main.yaml'), 'changed\n');
  git('commit', '-qam', 'second');
}

/** The tree as writer entries under `top/` (folders first in path order, like the download). */
async function entriesOf(root: string): Promise<ZipWriteEntry[]> {
  const tree = await treeOf(root);
  const out: ZipWriteEntry[] = [{ name: 'top/', kind: 'dir', mtime: T }];
  for (const t of tree) {
    if (t.kind === 'dir') out.push({ name: `top/${t.path}/`, kind: 'dir', mtime: T });
    else if (t.kind === 'file') out.push({ name: `top/${t.path}`, kind: 'file', mtime: T, executable: (t.mode & 0o111) !== 0, data: await fsp.readFile(path.join(root, t.path)) });
  }
  return out;
}

function comparable(tree: TreeEntry[], modes: boolean): unknown[] {
  return tree.map((t) => ({ path: t.path.normalize('NFC') === t.path ? t.path : `${t.path} (NFD)`, kind: t.kind, content: t.content, ...(modes && t.kind === 'file' ? { exec: (t.mode & 0o111) !== 0 } : {}) }));
}

async function roundTrip(): Promise<{ src: TreeEntry[]; out: TreeEntry[] }> {
  const root = path.join(dir, 'src');
  await sourceTree(root);
  const w = createZipWriter();
  const parts: Buffer[] = [];
  w.output.on('data', (c: Buffer) => parts.push(c));
  for (const e of await entriesOf(root)) await w.add(e);
  await w.finish();
  const zip = path.join(dir, 'p.zip');
  await fsp.writeFile(zip, Buffer.concat(parts));
  const dest = path.join(dir, 'out');
  await unpack(zip, dest);
  return { src: await treeOf(root), out: await treeOf(path.join(dest, 'top')) };
}

describe.skipIf(WIN)('the writer\'s output unpacked by Info-ZIP unzip (spec §13.15 Readers) — Linux half; cloud mode is Linux-only (spec §13)', () => {
  it('names (Unicode, NFD, spaces, deep folders, an empty folder), contents and exec bits, a .git that git reads', async () => {
    const { src, out } = await roundTrip();
    expect(comparable(out, true)).toEqual(comparable(src, true));
    for (const t of out) if (t.kind === 'file') expect(t.mode & 0o777, t.path).toBe((t.mode & 0o111) !== 0 ? 0o755 : 0o644);
    const log = execFileSync('git', ['log', '--format=%s'], { cwd: path.join(dir, 'out', 'top'), env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: dir } }).toString();
    expect(log.trim().split('\n')).toEqual(['second', 'first']);
    execFileSync('git', ['fsck', '--strict', '--no-progress'], { cwd: path.join(dir, 'out', 'top'), env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: dir }, stdio: 'pipe' });
  });
});

describe.runIf(WIN)('the writer\'s output unpacked by Windows tar.exe, the extractor Windows users have (spec §13.15 Readers, C4) — Windows half', () => {
  it('names (Latin-1 Unicode, spaces, deep folders, an empty folder), contents, a .git that git reads', async () => {
    const { src, out } = await roundTrip();
    expect(comparable(out, false)).toEqual(comparable(src, false));
    const log = execFileSync('git', ['-c', `safe.directory=*`, 'log', '--format=%s'], { cwd: path.join(dir, 'out', 'top') }).toString();
    expect(log.trim().split(/\r?\n/)).toEqual(['second', 'first']);
  });
});
