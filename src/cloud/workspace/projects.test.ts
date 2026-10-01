import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { removeTree } from '../../server/testSpawn';
import type { Clock } from '../contracts';
import { ProjectDirs, ProjectError } from './projects';

const POSIX = process.platform !== 'win32';
let dir: string;
let home: string;
let now: number;
const clock: Clock = { now: () => now };

function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
}

function dirs(): ProjectDirs {
  return new ProjectDirs({ home, clock, env: gitEnv() });
}

async function fakeProject(at: string, name = 'P'): Promise<void> {
  await fsp.mkdir(at, { recursive: true });
  await fsp.writeFile(path.join(at, '.hlg'), `halugraph: 0.1.0\nname: ${name}\ndescription: ""\nmain: main\n`);
}

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg ws projects ü-'));
  home = path.join(dir, 'home');
  await fsp.mkdir(path.join(home, 'projects'), { recursive: true });
  await fsp.writeFile(path.join(home, '.gitconfig'), '[user]\n\tname = T\n\temail = t@example.invalid\n');
  now = Date.UTC(2026, 9, 1, 12, 0, 0);
});
afterEach(async () => {
  await removeTree(dir);
});

describe('project discovery (spec §13.1: ~/projects/*/ with a .hlg)', () => {
  it('lists folders with a .hlg and a valid slug, with their names, sorted', async () => {
    await fakeProject(path.join(home, 'projects', 'b-proj'), 'Bee');
    await fakeProject(path.join(home, 'projects', 'a-proj'), 'Ä Name');
    await fsp.mkdir(path.join(home, 'projects', 'no-hlg'));
    await fakeProject(path.join(home, 'projects', 'Bad Name'));
    await fakeProject(path.join(home, 'projects', 'con')); // a Windows device name is never a slug
    await fsp.writeFile(path.join(home, 'projects', 'file'), 'x');
    await fsp.mkdir(path.join(home, 'projects', 'hlg-dir', '.hlg'), { recursive: true });
    const list = await dirs().list();
    expect(list.map((p) => [p.slug, p.name])).toEqual([
      ['a-proj', 'Ä Name'],
      ['b-proj', 'Bee'],
    ]);
  });
  it('a missing ~/projects lists nothing', async () => {
    await removeTree(path.join(home, 'projects'));
    expect(await dirs().list()).toEqual([]);
  });
  it.skipIf(!POSIX)('POSIX: a symlinked project folder resolves only inside the home (cloud mode is Linux-only, spec §13)', async () => {
    await fakeProject(path.join(dir, 'outside', 'proj'));
    await fakeProject(path.join(home, 'elsewhere', 'proj'), 'Inside');
    await fsp.symlink(path.join(dir, 'outside', 'proj'), path.join(home, 'projects', 'evil'));
    await fsp.symlink(path.join(home, 'elsewhere', 'proj'), path.join(home, 'projects', 'good'));
    await fsp.symlink('../../outside/proj', path.join(home, 'projects', 'rel-evil'));
    await fsp.symlink(home, path.join(home, 'projects', 'home-itself'));
    const d = dirs();
    expect((await d.list()).map((p) => p.slug)).toEqual(['good']);
    expect(await d.resolve('evil')).toBeNull();
    expect(await d.resolve('rel-evil')).toBeNull();
    expect(await d.resolve('home-itself')).toBeNull();
    expect(await d.resolve('good')).toBe(await fsp.realpath(path.join(home, 'elsewhere', 'proj')));
  });
  it('resolve refuses invalid slugs without touching the disk', async () => {
    const d = dirs();
    for (const bad of ['', '..', '../x', 'a/b', 'A', '-a', 'a-', 'con', 'x'.repeat(41), 'a\u0000']) expect(await d.resolve(bad), bad).toBeNull();
  });
});

describe('create', () => {
  it('runs halugraph init in ~/projects/<slug> with the given name and a commit', async () => {
    const d = dirs();
    const root = await d.create('my-synth', { name: 'My Synth', description: 'a synth' });
    expect(root).toBe(await fsp.realpath(path.join(home, 'projects', 'my-synth')));
    const hlg = await fsp.readFile(path.join(root, '.hlg'), 'utf8');
    expect(hlg).toContain('My Synth');
    expect(execFileSync('git', ['log', '--format=%s'], { cwd: root, env: gitEnv(), encoding: 'utf8' })).toContain('halugraph: initialize project');
    // no leftovers of the staging folder
    expect(fs.readdirSync(path.join(home, 'projects'))).toEqual(['my-synth']);
    expect((await d.list()).map((p) => p.slug)).toEqual(['my-synth']);
  });
  it('defaults the name to the slug', async () => {
    const d = dirs();
    const root = await d.create('plain', {});
    expect(await d.readName(root)).toBe('plain');
  });
  it('refuses an existing name (folder, file or symlink) and invalid slugs', async () => {
    const d = dirs();
    await fsp.mkdir(path.join(home, 'projects', 'taken'));
    await fsp.writeFile(path.join(home, 'projects', 'file'), '');
    await expect(d.create('taken', {})).rejects.toMatchObject({ status: 409, code: 'exists' });
    await expect(d.create('file', {})).rejects.toMatchObject({ status: 409 });
    await expect(d.create('Bad', {})).rejects.toMatchObject({ status: 400 });
    await expect(d.create('nul', {})).rejects.toBeInstanceOf(ProjectError);
  });
});

describe('rename and trash', () => {
  it('renames the folder; refuses a taken or invalid target and a missing source', async () => {
    const d = dirs();
    await fakeProject(path.join(home, 'projects', 'old'));
    await fakeProject(path.join(home, 'projects', 'other'));
    await d.rename('old', 'new');
    expect(fs.existsSync(path.join(home, 'projects', 'new', '.hlg'))).toBe(true);
    expect(fs.existsSync(path.join(home, 'projects', 'old'))).toBe(false);
    await expect(d.rename('new', 'other')).rejects.toMatchObject({ status: 409, code: 'exists' });
    await expect(d.rename('missing', 'x')).rejects.toMatchObject({ status: 404 });
    await expect(d.rename('new', 'BAD')).rejects.toMatchObject({ status: 400 });
    await expect(d.rename('new', 'new')).rejects.toMatchObject({ status: 409 });
  });
  it('moves to ~/.halugraph-trash/<slug>-<yyyymmddThhmmssZ>/, twice in one second gets a suffix', async () => {
    const d = dirs();
    await fakeProject(path.join(home, 'projects', 'p'));
    expect(await d.trash('p')).toBe('p-20261001T120000Z');
    await fakeProject(path.join(home, 'projects', 'p'));
    expect(await d.trash('p')).toBe('p-20261001T120000Z-2');
    expect(fs.readdirSync(path.join(home, '.halugraph-trash')).sort()).toEqual(['p-20261001T120000Z', 'p-20261001T120000Z-2']);
    await expect(d.trash('p')).rejects.toMatchObject({ status: 404 });
  });
  it.skipIf(!POSIX)('POSIX: trashing a symlinked project moves the link, never the target (cloud mode is Linux-only, spec §13)', async () => {
    const d = dirs();
    await fakeProject(path.join(home, 'elsewhere', 'proj'));
    await fsp.symlink(path.join(home, 'elsewhere', 'proj'), path.join(home, 'projects', 'linked'));
    const name = await d.trash('linked');
    expect(fs.lstatSync(path.join(home, '.halugraph-trash', name)).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(home, 'elsewhere', 'proj', '.hlg'))).toBe(true);
    await d.emptyTrash();
    expect(fs.existsSync(path.join(home, 'elsewhere', 'proj', '.hlg'))).toBe(true);
  });
  it('purges entries older than 7 days by their trash name only (never by mtime) and empties on request', async () => {
    const d = dirs();
    const trash = path.join(home, '.halugraph-trash');
    await fsp.mkdir(path.join(trash, 'old-20260920T000000Z', 'x'), { recursive: true });
    await fsp.mkdir(path.join(trash, 'old-20260920T000000Z-2'), { recursive: true });
    await fsp.mkdir(path.join(trash, 'new-20260930T000000Z'), { recursive: true });
    await fsp.mkdir(path.join(trash, 'odd name'), { recursive: true });
    await fsp.utimes(path.join(trash, 'odd name'), new Date(now - 30 * 86400_000), new Date(now - 30 * 86400_000));
    expect((await d.purgeTrash()).sort()).toEqual(['old-20260920T000000Z', 'old-20260920T000000Z-2']);
    expect(fs.readdirSync(trash).sort()).toEqual(['new-20260930T000000Z', 'odd name']);
    await d.emptyTrash();
    expect(fs.readdirSync(trash)).toEqual([]);
    // no trash folder at all is fine
    await removeTree(trash);
    expect(await d.purgeTrash()).toEqual([]);
    await d.emptyTrash();
  });
});

describe.skipIf(!POSIX)('a ~/.halugraph-trash that is no real folder is never followed (finding #46; POSIX: cloud mode is Linux-only, spec §13)', () => {
  const eightDaysAgo = () => new Date(now - 8 * 86400_000);

  it('a link to the home: purge and empty delete nothing (not ~/projects, not ~/.claude)', async () => {
    await fakeProject(path.join(home, 'projects', 'p'));
    await fsp.mkdir(path.join(home, '.claude'));
    await fsp.writeFile(path.join(home, '.claude', '.credentials.json'), '{}');
    for (const f of ['projects', '.claude']) await fsp.utimes(path.join(home, f), eightDaysAgo(), eightDaysAgo());
    await fsp.symlink('.', path.join(home, '.halugraph-trash'));
    const d = dirs();
    expect(await d.purgeTrash()).toEqual([]);
    await d.emptyTrash();
    expect(fs.readdirSync(home).sort()).toEqual(['.claude', '.gitconfig', '.halugraph-trash', 'projects']);
    expect(fs.existsSync(path.join(home, 'projects', 'p', '.hlg'))).toBe(true);
    expect(fs.existsSync(path.join(home, '.claude', '.credentials.json'))).toBe(true);
  });

  it('a link to another folder: entries with expired trash names there stay; trashing refuses (409) and moves nothing', async () => {
    const elsewhere = path.join(dir, 'elsewhere');
    await fsp.mkdir(path.join(elsewhere, 'old-20260920T000000Z'), { recursive: true });
    await fsp.symlink(elsewhere, path.join(home, '.halugraph-trash'));
    const d = dirs();
    expect(await d.purgeTrash()).toEqual([]);
    await d.emptyTrash();
    expect(fs.readdirSync(elsewhere)).toEqual(['old-20260920T000000Z']);
    await fakeProject(path.join(home, 'projects', 'p'));
    await expect(d.trash('p')).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/halugraph-trash/) });
    expect(fs.existsSync(path.join(home, 'projects', 'p', '.hlg'))).toBe(true);
    expect(fs.readdirSync(elsewhere)).toEqual(['old-20260920T000000Z']);
  });

  it('a file or a dangling link: purge and empty are no-ops, trashing refuses', async () => {
    await fakeProject(path.join(home, 'projects', 'p'));
    const d = dirs();
    await fsp.writeFile(path.join(home, '.halugraph-trash'), 'mine');
    expect(await d.purgeTrash()).toEqual([]);
    await d.emptyTrash();
    await expect(d.trash('p')).rejects.toMatchObject({ status: 409 });
    expect(fs.readFileSync(path.join(home, '.halugraph-trash'), 'utf8')).toBe('mine');
    await fsp.rm(path.join(home, '.halugraph-trash'));
    await fsp.symlink(path.join(dir, 'nowhere'), path.join(home, '.halugraph-trash'));
    expect(await d.purgeTrash()).toEqual([]);
    await expect(d.trash('p')).rejects.toMatchObject({ status: 409 });
    expect(fs.existsSync(path.join(dir, 'nowhere'))).toBe(false);
    expect(fs.existsSync(path.join(home, 'projects', 'p', '.hlg'))).toBe(true);
  });
});
