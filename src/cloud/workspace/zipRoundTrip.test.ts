/**
 * *(M7, zip; spec §13.15, acceptance criterion 2)* The round trip at the supervisor, with the real codec, through the
 * client as the gateway drives it: Download A (`POST /control/projects/a/zip`), upload the bytes (`POST
 * /control/uploads`) and make B from them (`POST /control/projects/zip`) — and again with the `.zip` rewritten without
 * Unix modes (an MS-DOS host, as Windows tools write it). B equals A: every file byte for byte with its mode, links,
 * the history, the uncommitted changes (staged ones come back unstaged), no remote, no warning (the seeded `.cmd`
 * matches its CRLF id); `.hlg` follows the dialog. Also: the headers and the top folder before the listing, with the
 * real writer. Cloud mode is Linux-only (spec §13): the suite skips elsewhere.
 */
import { spawnSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { initProject } from '../../server/init';
import { pythonZipInfo } from '../zip/pythonOracle';
import { treeOf } from '../zip/unpackOracle';
import { readAgentFilesRecord } from './agentFiles';
import { startZipWorld, type ZipWorld } from './testZipSupervisor';

const LINUX = process.platform === 'linux';
const STEM = 'a-20261003-1200';
let w: ZipWorld | null = null;

afterEach(async () => {
  await w?.close();
  w = null;
});

/** The `.zip` with every central record made by MS-DOS 2.0 and its external attributes without a Unix mode (0x10 on folders). */
function withoutUnixModes(zip: Buffer): Buffer {
  const out = Buffer.from(zip);
  const end = out.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = out.readUInt16LE(end + 10);
  let at = out.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    if (out.readUInt32LE(at) !== 0x02014b50) throw new Error(`no central record at ${at}`);
    const nameLen = out.readUInt16LE(at + 28);
    const name = out.subarray(at + 46, at + 46 + nameLen).toString('utf8');
    out.writeUInt16LE(20, at + 4); // made by MS-DOS, version 2.0
    out.writeUInt32LE(name.endsWith('/') ? 0x10 : 0, at + 38);
    at += 46 + nameLen + out.readUInt16LE(at + 30) + out.readUInt16LE(at + 32);
  }
  return out;
}

/** A project's files as a tree: files 0644 / 0755 (the writer's and the extractor's two modes), folders by kind only. */
async function filesOf(root: string): Promise<Awaited<ReturnType<typeof treeOf>>> {
  const ignored = /^(?:\.git|node_modules|util\/instance\.json)(?:\/|$)/;
  return (await treeOf(root)).filter((e) => !ignored.test(e.path)).map((e) => (e.kind === 'dir' ? { ...e, mode: 0, size: 0 } : e.kind === 'file' ? { ...e, mode: e.mode & 0o111 ? 0o755 : 0o644 } : e));
}

/** A seeded project A with a history (a branch, tags, an exec script, a link) and uncommitted changes of every kind. */
async function projectA(world: ZipWorld): Promise<string> {
  const a = path.join(world.projects, 'a');
  await initProject(a, { name: 'Project A', description: 'quotes "q", a dash — and ü', git: { env: world.env() } });
  const g = (...args: string[]) => world.git(a, ...args);
  const put = async (rel: string, text: string) => {
    await fsp.mkdir(path.dirname(path.join(a, rel)), { recursive: true });
    await fsp.writeFile(path.join(a, rel), text);
  };
  await put('notes/a.txt', 'a');
  await put('notes/b.txt', 'b');
  await put('notes/c.txt', 'c');
  await put('notes/ünï café.txt', 'unicode');
  await put('scripts/run2', '#!/bin/sh\necho run2\n');
  await fsp.chmod(path.join(a, 'scripts/run2'), 0o755);
  await fsp.symlink('notes', path.join(a, 'notes-link'));
  g('add', '-A');
  g('commit', '--quiet', '-m', 'notes');
  g('checkout', '--quiet', '-b', 'feature');
  await put('notes/f.txt', 'f');
  g('add', '-A');
  g('commit', '--quiet', '-m', 'feature');
  g('tag', 'v1');
  g('tag', '-a', 'v2', '-m', 'annotated');
  g('checkout', '--quiet', 'main');
  g('gc', '--quiet');
  await put('notes/later.txt', 'loose');
  g('add', '-A');
  g('commit', '--quiet', '-m', 'a loose commit');
  // uncommitted: modified, deleted, untracked, staged (a new file and a change); ignored files never travel
  await put('notes/a.txt', 'a, modified');
  await fsp.rm(path.join(a, 'notes/b.txt'));
  await put('notes/u.txt', 'untracked');
  await put('notes/s.txt', 'staged new');
  await put('notes/c.txt', 'c, staged change');
  g('add', 'notes/s.txt', 'notes/c.txt');
  await put('node_modules/x/index.js', 'ignored');
  await put('util/instance.json', '{}');
  return a;
}

describe.skipIf(!LINUX)('(M7, zip) the round trip: Download A, upload it as B (cloud mode is Linux-only, spec §13)', () => {
  it('the headers and the top folder arrive before the listing ends (the real writer)', async () => {
    let release!: () => void;
    const listed = new Promise<void>((r) => (release = r));
    w = await startZipWorld({ zipHooks: { afterListing: () => listed } });
    await projectA(w);
    const stream = await w.client.zip!('a', { history: true, folder: STEM }, new AbortController().signal);
    const it = stream[Symbol.asyncIterator]();
    const first = (await it.next()).value as Buffer;
    expect(first.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    expect(first.includes(Buffer.from(`${STEM}/`))).toBe(true);
    release();
    const rest: Buffer[] = [first];
    for (let r = await it.next(); !r.done; r = await it.next()) rest.push(r.value as Buffer);
    const file = path.join(w.dir, 'a.zip');
    await fsp.writeFile(file, Buffer.concat(rest));
    expect(pythonZipInfo(file, { summary: true })).toMatchObject({ testzip: null });
  });

  it('B equals A: files byte for byte with their modes and links, the history, the uncommitted changes (staged → unstaged); no remote, no warning, no record', async () => {
    w = await startZipWorld();
    const a = await projectA(w);
    const zip = await w.download('a', { history: true, folder: STEM });
    const made = await w.create(zip, { slug: 'b', file: `${STEM}.zip` });
    expect(made).toMatchObject({ slug: 'b' });
    expect(made.warnings).toBeUndefined();
    const b = path.join(w.projects, 'b');
    expect(await readAgentFilesRecord(b)).toBeNull();
    expect(await filesOf(b)).toEqual(await filesOf(a));
    expect((await fsp.stat(path.join(b, 'scripts/run2'))).mode & 0o777).toBe(0o755);
    expect(await fsp.readlink(path.join(b, 'notes-link'))).toBe('notes');
    const ga = (...args: string[]) => w!.git(a, ...args);
    const gb = (...args: string[]) => w!.git(b, ...args);
    for (const args of [['log', '--all', '--format=%H %s'], ['branch', '--format=%(refname:short)'], ['tag'], ['rev-parse', 'HEAD'], ['symbolic-ref', 'HEAD']]) expect([args.join(' '), gb(...args)]).toEqual([args.join(' '), ga(...args)]);
    expect(spawnSync('git', ['fsck', '--strict', '--no-progress'], { cwd: b, env: w.env() }).status).toBe(0);
    expect(gb('remote')).toBe('');
    expect(await fsp.readFile(path.join(b, '.hlg'), 'utf8')).toBe(await fsp.readFile(path.join(a, '.hlg'), 'utf8'));
    // staged changes come back unstaged: B's status is A's after `git reset`
    ga('reset', '--quiet');
    expect(gb('status', '--porcelain')).toBe(ga('status', '--porcelain'));
    expect(gb('status', '--porcelain')).toMatch(/^ M notes\/a\.txt$/m);
    expect(gb('status', '--porcelain')).toMatch(/^ D notes\/b\.txt$/m);
    expect(gb('status', '--porcelain')).toMatch(/^\?\? notes\/s\.txt$/m);
    expect(await w.leftovers()).toEqual({ projects: ['a', 'b'], tmp: [] });
  });

  it('the .zip rewritten without Unix modes (an MS-DOS host): the same files and modes (tracked exec bits from HEAD\'s tree), history and changes', async () => {
    w = await startZipWorld();
    const a = await projectA(w);
    // a link cannot travel without a Unix mode: A's is deleted (uncommitted) before this download
    await fsp.rm(path.join(a, 'notes-link'));
    w.git(a, 'reset', '--quiet');
    const zip = withoutUnixModes(await w.download('a', { history: true, folder: STEM }));
    const file = path.join(w.dir, 'dos.zip');
    await fsp.writeFile(file, zip);
    const py = pythonZipInfo(file);
    expect(py.entries!.every((i) => i.create_system === 0)).toBe(true);
    const made = await w.create(zip, { slug: 'b2', file: 'dos.zip' });
    expect(made.warnings).toBeUndefined();
    const b = path.join(w.projects, 'b2');
    expect(await filesOf(b)).toEqual(await filesOf(a));
    for (const exec of ['scripts/run2', 'tools/cmd/halugraph-client']) expect([exec, (await fsp.stat(path.join(b, exec))).mode & 0o777]).toEqual([exec, 0o755]);
    expect(w.git(b, 'log', '--all', '--format=%H')).toBe(w.git(a, 'log', '--all', '--format=%H'));
    expect(w.git(b, 'status', '--porcelain')).toBe(w.git(a, 'status', '--porcelain'));
    expect(w.git(b, 'status', '--porcelain')).toMatch(/^ D notes-link$/m);
  });

  it('.hlg follows the dialog (D8): the title and the description, committed alone when the .zip\'s .hlg is HEAD\'s', async () => {
    w = await startZipWorld();
    const a = await projectA(w);
    const zip = await w.download('a', { history: true, folder: STEM });
    const made = await w.create(zip, { slug: 'b3', file: `${STEM}.zip`, name: 'Dialog Title', description: 'from the dialog' });
    expect(made).toMatchObject({ slug: 'b3', name: 'Dialog Title' });
    const b = path.join(w.projects, 'b3');
    const hlg = await fsp.readFile(path.join(b, '.hlg'), 'utf8');
    expect(hlg).toMatch(/^name: Dialog Title$/m);
    expect(hlg).toMatch(/^description: from the dialog$/m);
    expect(w.git(b, 'log', '--format=%s')).toBe(`halugraph: new project b3 from an uploaded .zip\n${w.git(a, 'log', '--format=%s')}`);
    expect(w.git(b, 'log', '-1', '--format=%an', 'HEAD')).toBe('T');
    expect(w.git(b, 'show', '--name-only', '--format=', 'HEAD')).toBe('.hlg');
  });
});
